// Provider transform + async runtime model discovery lifecycle.
//
// The provider transform is a synchronous mutation phase: it reads only the
// captured last-known-good discovery snapshot and never performs I/O. The
// asynchronous `listModels({ cwd })` discovery runs outside transforms, guarded
// by a generation token (stale completions after logout or a newer discovery
// are discarded) and coalesced (concurrent discover() calls share one in-flight
// call). `provider.reload()` is only ever called from discovery code paths, never
// from inside the transform. Duplicate runtime modelIds or an exception leave the
// previous provider data untouched; an empty list is an answer and removes all models.
// A failed or late probe is reported on stderr; unless the failure is final, it is
// retried with bounded backoff while the connection stays active.
// The SDK import stays lazy so dist/server.js loads under plain Node.
import type { Integration, Model, Plugin, Provider } from "@opencode/plugin"
import type { KiroACPProviderSettings, ListModelsOptions, ModelWithEfforts } from "kiro-acp-ai-provider"
import { accountEnv, configuredEnv, connectedAccount, type KiroAccount } from "./account.js"
import { accountError, refuseStoredLogin } from "./api-key.js"
import { KIRO_INTEGRATION_ID, KIRO_INTEGRATION_NAME } from "./auth.js"
import { type HostEvent, listenToHostEvents } from "./host-events.js"
import { createEngineProbe, hasEngineStatus, type EngineProbe, type EngineStatus } from "./engine.js"
import { isEngineRefusal, isKeyRefusal, isNotLoggedInMessage, MISSING_CLI } from "./retry.js"
import { bundledModelInfos } from "./kiro-models.js"
import { ACCOUNT_CHANGED, STARTUP_CHECK_FAILED, type StartupSource, type StartupUpdate } from "./startup.js"

// the provider is resolved via `Provider.Info.package` (normalized to the
// package name for the SDK event).
export const KIRO_PROVIDER_ID = "kiro"
export const KIRO_PROVIDER_PACKAGE = "aisdk:kiro-acp-ai-provider"

// Derive editor, record and mutation types from the installed domains;
// the editor is not exported from the package root.
type ProviderEditor = Parameters<Parameters<Plugin.Context["provider"]["transform"]>[0]>[0]
type ProviderRecord = ReturnType<ProviderEditor["get"]>
type MutableProvider = Parameters<Parameters<ProviderEditor["update"]>[1]>[0]
type MutableModel = Parameters<Parameters<ProviderEditor["models"]["update"]>[2]>[0]

// DeepMutable maps over branded-string intersections and yields a non-string
// mapped type; at runtime these values are plain strings, so reads coerce back
function asString(value: unknown): string {
  return value as string
}

// resolved plugin options (defaults applied by src/server.ts `resolveOptions`).
// Configured-agent permissions belong to the SDK, without blanket tool trust.
// `cwd` is not an option: the per-location `integration.list().location.directory`
// derivation is strictly better than a user-supplied path.
//
// `stall` mirrors the SDK's `KiroACPProviderSettings.stall` (stall watchdog:
// `afterMs` silence threshold, `live` channel for the notice) plus `live: "tui"`,
// which the `sdk` hook removes before the SDK sees it. It is optional
// end to end: when the user sets nothing it stays undefined and is omitted
// from the emitted provider settings, so the SDK defaults apply.
// @since 0.5.0-beta.5 (`stall`)
export interface KiroPluginOptions {
  agent: string
  mcpTimeout: number
  discover: boolean
  engine?: "v2" | "v3"
  stall?: { afterMs?: number; live?: NonNullable<KiroACPProviderSettings["stall"]>["live"] | "tui" }
}

// per-location discovery state, created during `src/server.ts` setup. `cwd`
// comes from a public location-bearing response during setup — never from
// `process.cwd()` captured at module load. `options` are the resolved plugin
// options the transform emits into `provider.settings`.
//
// `probeTimer` bounds the in-flight `listModels` call; `retryTimer` holds the
// next scheduled attempt after a failed or timed-out probe (the attempt count
// of the current chain travels as a parameter, not in state). Both timers are
// cleared by cleanup: a generation bump alone would only make a fired timer a
// no-op, it would not remove the pending handle.
export interface DiscoveryState {
  cwd: string
  options: KiroPluginOptions
  /** Changes with every setup and account, so the host drops models it cached for a former one. */
  instance?: string
  reportEngine?: (status: EngineStatus) => void
  startup?: (update: StartupUpdate) => void
  /** Called with the account each discovery is for. */
  connected?: (account: KiroAccount) => void
  connectionKey?: string
  engineProbe?: EngineProbe
  snapshot: readonly ModelWithEfforts[] | undefined
  generation: number
  inflight: Promise<void> | undefined
  probeTimer: ReturnType<typeof setTimeout> | undefined
  retryTimer: ReturnType<typeof setTimeout> | undefined
}

// upper bound for one `listModels` probe. The SDK call has no cancellation, so
// a probe that outlives the deadline is only abandoned: its eventual result is
// judged by the generation token like any other completion.
const DISCOVERY_TIMEOUT_MS = 60_000
class DiscoveryDeadlineError extends Error {}

// delays before the next attempt after the first, second and third failure of
// one discovery chain; the chain stops after the last step until the next
// credential event or explicit discover() starts a new one.
const RETRY_BACKOFF_MS: readonly number[] = [5_000, 20_000, 60_000]

// stderr is the only diagnostics channel available to a server plugin (the
// host prints it under `opencode serve` / OPENCODE_PRINT_LOGS=1). The prefix
// is stable so operators can grep for it.
const LOG_PREFIX = "[opencode-kiro]"

const LOGGED_OUT = "Not logged in. Run 'kiro-cli login' and connect Kiro."

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function cancelRetry(state: DiscoveryState): void {
  if (state.retryTimer !== undefined) {
    clearTimeout(state.retryTimer)
    state.retryTimer = undefined
  }
}

function clearDiscoveryTimers(state: DiscoveryState): void {
  state.engineProbe?.cancel()
  if (state.probeTimer !== undefined) {
    clearTimeout(state.probeTimer)
    state.probeTimer = undefined
  }
  cancelRetry(state)
}

// Withdraws the models of a former account; a listing that still runs for it is not published.
function dropModels(state: DiscoveryState): void {
  clearDiscoveryTimers(state)
  state.generation += 1
  state.snapshot = undefined
  state.inflight = undefined
}

// discovery resources tracked for the aggregated cleanup (same pattern as
// AuthResources): transform disposer, event listener disposer, and the state
// carrying the inflight promise, the probe/retry timers and the generation
// counter (invalidated on cleanup by a final bump).
export interface DiscoveryResources {
  state: DiscoveryState | undefined
  disposeTransform: (() => Promise<void>) | undefined
  stopEvents: (() => Promise<void>) | undefined
  startupSource?: StartupSource
  connected?: DiscoveryState["connected"]
  /** Makes the host resolve its models again. */
  forgetModels?: () => void
  /** Withdraws the models of an account that is no longer connected. */
  dropModels?: () => void
}

export function createDiscoveryResources(): DiscoveryResources {
  return {
    state: undefined,
    disposeTransform: undefined,
    stopEvents: undefined,
  }
}

// Empty runtime efforts preserve bundled variants; nonempty lists replace them in order,
// while a defined baseline effort is forwarded unchanged through model.settings.effort.
//
// The variant settings key must be the SDK's own `KiroACPProviderSettings.effort`
// key: the host overlays the selected variant's settings onto `model.settings`,
// which becomes the aisdk hooks' `event.options`, and the `language` hook in
// src/server/aisdk.ts reads `event.options.effort` to forward it per request.
// The `satisfies` pin makes an SDK key rename a compile error here.
function effortSettings(effort: string): { effort: string } {
  return { effort } satisfies Pick<KiroACPProviderSettings, "effort">
}

function applyEfforts(model: MutableModel, runtimeModel: ModelWithEfforts): void {
  if (runtimeModel.runtimeEfforts.length === 0) return

  if (runtimeModel.baselineEffort !== undefined) {
    model.settings = { ...model.settings, ...effortSettings(runtimeModel.baselineEffort) }
  }

  model.variants = runtimeModel.runtimeEfforts
    .map((effort) => ({ id: effort as Model.VariantID, settings: effortSettings(effort) }))
}

/** Context limit of models known only from discovery; differs from the host's 200,000, which a user may configure. */
export const UNKNOWN_CONTEXT = 199_999

// Bundled metadata fills gaps until a successful inventory takes authority, even if empty.
export function applyProviderSnapshot(editor: ProviderEditor, state: DiscoveryState): void {
  editor.add({ info: { id: KIRO_PROVIDER_ID as Provider.ID, name: KIRO_INTEGRATION_NAME,
    integrationID: KIRO_INTEGRATION_ID as Integration.ID, package: KIRO_PROVIDER_PACKAGE, activation: "auto",
    settings: { ...editor.get(KIRO_PROVIDER_ID)?.provider.settings } },
    models: bundledModelInfos(KIRO_PROVIDER_ID as Provider.ID, state.options.engine) })
  applyProviderSettings(editor, state)
  const snapshot = state.snapshot
  if (snapshot === undefined) return

  const runtime = new Map(snapshot.map((model) => [model.modelId, model]))
  const record: ProviderRecord = editor.get(KIRO_PROVIDER_ID)
  for (const [catalogKey, catalogModel] of Array.from(record!.models.entries())) {
    const runtimeModel = runtime.get(asString(catalogModel.modelID))
    if (runtimeModel === undefined) {
      editor.models.remove(KIRO_PROVIDER_ID, catalogKey)
      continue
    }
    editor.models.update(KIRO_PROVIDER_ID, catalogKey, (model) => applyEfforts(model, runtimeModel))
  }
  const known = new Set([...editor.get(KIRO_PROVIDER_ID)!.models.values()].map((model) => asString(model.modelID)))
  for (const model of snapshot) {
    if (known.has(model.modelId)) continue
    editor.models.update(KIRO_PROVIDER_ID, model.modelId, (entry) => {
      entry.name = model.name || model.modelId
      entry.modelID = model.modelId as Model.ID
      entry.limit = { ...entry.limit, context: UNKNOWN_CONTEXT }
      applyEfforts(entry, model)
    })
  }
}

function applyProviderSettings(
  editor: ProviderEditor,
  state: DiscoveryState,
): void {
  editor.update(KIRO_PROVIDER_ID, (provider: MutableProvider) => {
    const { trustAllTools: _blanketTrust, ...settings } = provider.settings ?? {}
    provider.name = KIRO_INTEGRATION_NAME
    provider.integrationID = KIRO_INTEGRATION_ID as Integration.ID
    provider.package = KIRO_PROVIDER_PACKAGE
    provider.settings = {
      ...settings,
      cwd: state.cwd,
      agent: state.options.agent,
      mcpTimeout: state.options.mcpTimeout,
      instance: state.instance,
      ...(state.options.engine !== undefined ? { engine: state.options.engine } : {}),
      ...(state.options.stall !== undefined ? { stall: state.options.stall } : {}),
    }
  })
}

function connectionKey(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const connection = value as { type?: unknown; id?: unknown; name?: unknown }
  if (connection.type === "credential" && typeof connection.id === "string") return `credential:${connection.id}`
  if (connection.type === "env" && typeof connection.name === "string") return `env:${connection.name}`
  return undefined
}

// hosts whose connections carry no identity have no key to compare
function accountRefusal(active: unknown, expected: string | undefined): Error | undefined {
  if (!active) return new Error(LOGGED_OUT)
  return expected !== undefined && connectionKey(active) !== expected ? new Error(ACCOUNT_CHANGED) : undefined
}

const checkFailed = (error: unknown) =>
  new Error(`${STARTUP_CHECK_FAILED} ${describeError(error)}`, { cause: error })

async function reloadModels(context: Plugin.Context): Promise<void> {
  try { await context.provider.reload() } catch (error) {
    console.error(`${LOG_PREFIX} model reload after a connection change failed: ${describeError(error)}`)
  }
}

async function verifyAccount(context: Plugin.Context, expected: string | undefined): Promise<void> {
  let active: unknown
  try { active = await context.integration.connection.active(KIRO_INTEGRATION_ID) }
  catch (error) { throw checkFailed(error) }
  const refusal = accountRefusal(active, expected)
  if (refusal) throw refusal
}

// discovery operation factory. The returned `discover(reason)`:
// 1. reads `connection.active("kiro")`; only the newest of overlapping reads decides
// 2. not active -> cancel any pending retry, clear the snapshot, bump the generation, fail
//    waiting requests with the login cause, reload
// 3. name the account to the queue, which binds or refuses its waiting requests; another account
//    first drops the running attempt and the old models
// 4. coalesces onto an existing in-flight discovery
// 5. runs `listModels({ cwd, engine, env })` with the account's environment under a captured
//    generation token, bounded by DISCOVERY_TIMEOUT_MS; stale completions
//    (`gen !== state.generation`) are discarded silently. For an API key, a stored kiro-cli login
//    is ruled out first
// 6. unique case-sensitive modelIds replace the snapshot, then reload; duplicates and exceptions
//    keep the previous one
//
// A failed or timed-out probe schedules the next attempt after RETRY_BACKOFF_MS[attempt]; the
// attempt goes through the same steps, so a logout or account change found then is handled alike.
// Login, key, engine and missing-CLI failures end the chain at once; the next message
// starts a new one with `discover("request")`, which waits for its own answer. A new discover() cancels the
// pending retry before it starts its own probe, so one attempt chain exists per location. Every
// current failure is reported on stderr with the `[opencode-kiro]` prefix.
export function createDiscover(
  context: Plugin.Context,
  state: DiscoveryState,
): (reason: string, attempt?: number) => Promise<void> {
  const engineProbe = (state.engineProbe ??= createEngineProbe())
  const ready = () => state.startup?.({ kind: "ready", models: state.snapshot })
  // Drops the running attempt first, so no later request joins it.
  const fail = (error: unknown, missingCli = false) => {
    state.inflight = undefined
    cancelRetry(state)
    state.startup?.({ kind: "failed", error, missingCli })
  }
  const reload = () => reloadModels(context)
  // apply one probe result: stale or duplicate-id results leave the previous
  // snapshot untouched. A result for the current generation also makes any
  // pending retry redundant.
  async function publish(gen: number, discovered: readonly ModelWithEfforts[]): Promise<void> {
    // stale: logout, a newer discovery or cleanup bumped the generation mid-flight
    if (gen !== state.generation) return
    // Recheck the active account before publication; identity-less hosts use generation checks.
    const expected = state.connectionKey
    const active = await context.integration.connection.active(KIRO_INTEGRATION_ID)
    if (gen !== state.generation) return
    const refusal = accountRefusal(active, expected)
    if (refusal) {
      const known = state.snapshot !== undefined
      state.snapshot = undefined
      fail(refusal)
      if (known) await reload()
      return
    }
    const uniqueIds = new Set(discovered.map((model) => model.modelId))
    if (uniqueIds.size !== discovered.length) {
      cancelRetry(state)
      ready()
      console.error(
        `${LOG_PREFIX} model discovery for ${state.cwd} returned duplicate model ids; catalog left unchanged`,
      )
      return
    }
    cancelRetry(state)
    state.snapshot = discovered
    await context.provider.reload()
    if (gen === state.generation) ready()
  }

  // rejects once the probe deadline passes. The SDK promise cannot be
  // cancelled, so after the deadline it is only abandoned: a completion that
  // still arrives is handed to publish(), where the generation token decides.
  // A retry bumps the generation and turns the abandoned result stale; until
  // a retry starts (or after the chain has given up) a late result for the
  // still-current generation is applied, which is the desired outcome.
  function probeDeadline(gen: number, probe: Promise<readonly ModelWithEfforts[]>): Promise<never> {
    return new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => {
        if (state.probeTimer === timer) state.probeTimer = undefined
        void probe.then((discovered) => publish(gen, discovered)).catch(() => {})
        reject(new DiscoveryDeadlineError(`no response after ${DISCOVERY_TIMEOUT_MS / 1000}s`))
        engineProbe.cancel()
      }, DISCOVERY_TIMEOUT_MS)
      state.probeTimer = timer
      const settle = (): void => {
        clearTimeout(timer)
        if (state.probeTimer === timer) state.probeTimer = undefined
      }
      probe.then(settle, settle)
    })
  }

  async function runDiscovery(gen: number, attempt: number, active: unknown): Promise<void> {
    let account: KiroAccount | undefined
    try {
      const probe = (async () => {
        account = await connectedAccount(context, active)
        if (gen === state.generation) state.connected?.(account)
        const env = accountEnv(account, await configuredEnv(context))
        if (account.type === "key") await refuseStoredLogin(env)
        const sdk = await import("kiro-acp-ai-provider")
        // A superseded run must not reach the probe, where it would cancel its successor's.
        if (gen !== state.generation) throw new Error("Kiro discovery was superseded")
        const target = { cwd: state.cwd, ...(env && { env }) }
        // A key needs long to start, so listing its models chooses the engine and the first message reports it.
        const probes = state.options.engine === undefined && account.type === "login"
        const resolved = probes ? await engineProbe.run(target) : undefined
        if (gen !== state.generation) throw new Error("Kiro discovery was superseded")
        if (resolved) state.reportEngine?.(resolved)
        const selected = state.options.engine
        const engine = selected ?? resolved?.engine
        const options = {
          ...target,
          ...(engine === undefined ? {} : { engine }),
        } satisfies ListModelsOptions
        const models = await sdk.listModels(options)
        if (selected && gen === state.generation && "ACPClient" in sdk && hasEngineStatus(sdk.ACPClient.prototype)) {
          state.reportEngine?.({ engine: selected, selection: "explicit", ready: true })
        }
        return models
      })()
      const discovered = await Promise.race([probe, probeDeadline(gen, probe)])
      await publish(gen, discovered)
    } catch (cause) {
      // superseded mid-flight: the outcome no longer matters, stay silent
      if (gen !== state.generation) return
      const error = account ? accountError(account, cause) : cause
      const message = describeError(error)
      const missingCli = message.startsWith(MISSING_CLI)
      const terminal = missingCli || isEngineRefusal(message) || isNotLoggedInMessage(error) ||
        message.startsWith(STARTUP_CHECK_FAILED) || isKeyRefusal(message)
      const delay: number | undefined = terminal ? undefined : RETRY_BACKOFF_MS[attempt]
      if (terminal) fail(error, missingCli)
      else if (state.snapshot !== undefined || delay === undefined) ready()
      else state.startup?.({ kind: "pending", nonFinalFailure: !(error instanceof DiscoveryDeadlineError) })
      const restart = terminal ? "message or credential change" : "credential change"
      const next = delay === undefined ? `giving up until the next ${restart}` : `retrying in ${delay / 1000}s`
      console.error(
        `${LOG_PREFIX} model discovery failed for ${state.cwd} (attempt ${attempt + 1}/${RETRY_BACKOFF_MS.length + 1}): ${message}; ${next}`,
      )
      if (delay !== undefined) scheduleRetry(attempt + 1, delay)
    }
  }

  // start one probe under a fresh generation and track it as the in-flight
  // discovery other callers coalesce onto
  function start(attempt: number, active: unknown): Promise<void> {
    const gen = ++state.generation
    if (state.snapshot === undefined) state.startup?.({ kind: "pending" })
    const run = runDiscovery(gen, attempt, active).finally(() => {
      if (state.inflight === run) state.inflight = undefined
    })
    state.inflight = run
    return run
  }

  function scheduleRetry(attempt: number, delay: number): void {
    cancelRetry(state)
    state.retryTimer = setTimeout(() => {
      state.retryTimer = undefined
      void discover("retry", attempt).catch(() => {})
    }, delay)
  }

  // Connection reads can overlap and resolve out of order. Only the newest one decides; the
  // callers of older ones settle with it.
  let reads = 0
  let newest: Promise<void> = Promise.resolve()

  function discover(_reason: string, attempt = 0): Promise<void> {
    return (newest = decide(++reads, attempt))
  }

  async function decide(read: number, attempt: number): Promise<void> {
    const gen = state.generation
    let active: unknown
    try {
      active = await context.integration.connection.active(KIRO_INTEGRATION_ID)
    } catch (error) {
      if (read !== reads) return newest
      const unreadable = checkFailed(error)
      // a running or scheduled attempt still settles the requests bound to its account
      if (state.inflight === undefined && state.retryTimer === undefined) fail(unreadable)
      throw unreadable
    }
    if (read !== reads) return newest
    if (gen !== state.generation) return // disposed during the read

    if (!active) {
      clearDiscoveryTimers(state)
      state.generation += 1
      const known = [state.snapshot, state.connectionKey, state.inflight].some((value) => value !== undefined)
      state.snapshot = undefined
      state.connectionKey = undefined
      state.connected?.({ type: "login" })
      fail(new Error(LOGGED_OUT))
      if (known) await reload()
      return
    }

    const key = connectionKey(active)
    if (state.connectionKey !== undefined && key !== state.connectionKey) {
      dropModels(state)
      attempt = 0
      // Withdraw the old account's models now; the new list may take a minute or never arrive.
      void reload()
    }
    state.connectionKey = key
    state.startup?.({ kind: "account", key })

    if (state.inflight !== undefined) return state.inflight

    // a fresh chain supersedes any pending retry of the previous one
    cancelRetry(state)
    return start(attempt, active)
  }

  return discover
}

// Credential-event filter covering both host generations. Older hosts emit
// `integration.connection.updated`; newer hosts replaced it with
// `credential.updated` + `credential.switched` (multi-account credentials).
// The plugin accepts all three names: a host never fires both generations, so
// listening for both is safe either way.
//
// The legacy name is absent from the installed d.ts event-type union, so a
// typed literal comparison would not compile (TS2367). `event.type` is read
// through a widened `string` for the legacy check; this is deliberate
// backward compatibility, not dead code.
function isKiroCredentialEvent(event: HostEvent): boolean {
  const type: string = event.type

  // legacy hosts (pre multi-account): kiro-scope on the payload
  if (type === "integration.connection.updated") {
    const data = (event as { data?: { integrationID?: unknown } }).data
    return data?.integrationID === KIRO_INTEGRATION_ID
  }

  // new hosts: `{integrationID, credentialID(nullable)}` — kiro-scope on
  // integrationID; credentialID (null on sign-out of the active credential)
  // is irrelevant here — discover() re-checks connection.active anyway
  if (event.type === "credential.switched") {
    return asString(event.data.integrationID) === KIRO_INTEGRATION_ID
  }

  // Empty legacy payloads trigger an active-connection check; foreign integrations never do.
  if (type !== "credential.updated") return false
  const data = (event as { data?: { integrationID?: unknown } }).data
  return data?.integrationID === undefined || data.integrationID === KIRO_INTEGRATION_ID
}

// register the provider transform + event consumer and, unless `options.discover`
// is false, start one initial discovery. Returns one disposer that invalidates
// pending generations, clears the probe/retry timers, stops/awaits the event
// consumer and the engine probe, and unregisters the transform. An in-flight
// `listModels` has no documented cancellation, so it is not awaited; the final
// generation bump guarantees its completion is discarded.
export async function registerDiscovery(
  context: Plugin.Context,
  resources: DiscoveryResources,
  options: KiroPluginOptions,
  reportEngine?: (status: EngineStatus) => void,
  startup?: (update: StartupUpdate) => void,
  engineProbe?: EngineProbe,
): Promise<() => Promise<void>> {
  // per-location cwd from a public location-bearing response — never
  // process.cwd() at module load, and never a plugin option
  const { location } = await context.integration.list()
  const state: DiscoveryState = {
    cwd: location.directory,
    options,
    instance: crypto.randomUUID(),
    reportEngine,
    startup,
    connected: resources.connected,
    engineProbe,
    snapshot: undefined,
    generation: 0,
    inflight: undefined,
    probeTimer: undefined,
    retryTimer: undefined,
  }
  resources.state = state

  const discover = createDiscover(context, state)
  resources.startupSource = { recover: () => discover("request"), verifyAccount: (key) => verifyAccount(context, key) }
  resources.dropModels = () => dropModels(state)
  resources.forgetModels = () => {
    state.instance = crypto.randomUUID()
    void reloadModels(context)
  }

  const registration = await context.provider.transform((editor) =>
    applyProviderSnapshot(editor, state),
  )
  resources.disposeTransform = registration.dispose

  // Login/logout is never inferred from the event: discover() re-checks
  // `connection.active`. It is not awaited, so the burst of credential events
  // one login emits coalesces onto a single probe.
  resources.stopEvents = listenToHostEvents(context, "credential", (event, renewed) => {
    // Credential events may have been missed while disconnected.
    const recheck = renewed && (options.discover || state.generation > 0)
    if (recheck || isKiroCredentialEvent(event)) void discover(event.type).catch(() => {})
  })

  // setup kick-off: one coalesced discovery, fire-and-forget so setup does
  // not block on the connection read or model listing.
  // `discover: false` gates only this setup-time kick-off — the event-driven
  // path (listenToHostEvents → discover) stays live so a user who logs in later
  // still gets models.
  if (options.discover) void discover("setup").catch(() => {})
  else startup?.({ kind: "ready" })

  return async () => {
    // final bump: any in-flight discovery completion becomes stale. The bump
    // alone would leave a scheduled retry or probe deadline pending (fired as
    // a no-op later), so the timers are cleared explicitly.
    state.generation += 1
    clearDiscoveryTimers(state)

    const errors: unknown[] = []

    const stopEvents = resources.stopEvents
    resources.stopEvents = undefined
    if (stopEvents !== undefined) await stopEvents() // never rejects

    const disposeTransform = resources.disposeTransform
    resources.disposeTransform = undefined
    if (disposeTransform !== undefined) {
      try {
        await disposeTransform()
      } catch (error) {
        errors.push(error)
      }
    }

    await state.engineProbe?.close()
    if (errors.length > 0) throw new AggregateError(errors, "kiro discovery cleanup failures")
  }
}
