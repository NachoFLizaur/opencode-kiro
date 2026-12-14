// Provider transform + async runtime model discovery lifecycle.
//
// The provider transform is a synchronous mutation phase: it reads only the
// captured last-known-good discovery snapshot and never performs I/O. The
// asynchronous `listModels({ cwd })` discovery runs outside transforms, guarded
// by a generation token (stale completions after logout or a newer discovery
// are discarded) and coalesced (concurrent discover() calls share one in-flight
// call). `provider.reload()` is only ever called from discovery code paths, never
// from inside the transform. Discovery fails open: an empty snapshot, duplicate
// runtime modelIds, or an exception leave the previous provider data untouched.
// A probe that fails or exceeds its deadline is reported on stderr and retried
// with bounded backoff while the connection stays active.
// The SDK import stays lazy so dist/server.js loads under plain Node.
import type { Integration, Model, Plugin, Provider } from "@opencode/plugin"
import type { KiroACPProviderSettings, ListModelsOptions, ModelWithEfforts } from "kiro-acp-ai-provider"
import { KIRO_INTEGRATION_ID, KIRO_INTEGRATION_NAME } from "./auth.js"
import { resolveDiscoveryEngine, supportsEngineStatus, type EngineStatus } from "./engine.js"
import { isEngineRefusal, isNotLoggedInMessage } from "./retry.js"
import { bundledModelInfos } from "./kiro-models.js"
import type { StartupState } from "./startup.js"

// the provider is resolved via `Provider.Info.package` (normalized to the
// package name for the SDK event).
export const KIRO_PROVIDER_ID = "kiro"
export const KIRO_PROVIDER_PACKAGE = "aisdk:kiro-acp-ai-provider"

// Derive editor, record, mutation and event types from the installed domains;
// the editor and event union are not exported from the package root.
type ProviderEditor = Parameters<Parameters<Plugin.Context["provider"]["transform"]>[0]>[0]
type ProviderRecord = ReturnType<ProviderEditor["get"]>
type MutableProvider = Parameters<Parameters<ProviderEditor["update"]>[1]>[0]
type MutableModel = Parameters<Parameters<ProviderEditor["models"]["update"]>[2]>[0]
type ServerEvent =
  ReturnType<Plugin.Context["event"]["subscribe"]> extends AsyncIterable<infer E> ? E : never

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
// `afterMs` silence threshold, `live` channel for the notice). It is optional
// end to end: when the user sets nothing it stays undefined and is omitted
// from the emitted provider settings, so the SDK defaults apply.
// @since 0.5.0-beta.5 (`stall`)
export interface KiroPluginOptions {
  agent: string
  mcpTimeout: number
  discover: boolean
  engine?: "v2" | "v3"
  stall?: NonNullable<KiroACPProviderSettings["stall"]>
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
  reportEngine?: (status: EngineStatus) => void
  startup?: (state: StartupState) => void
  connectionKey?: string
  routeBeforeDiscovery?: boolean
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
  if (state.probeTimer !== undefined) {
    clearTimeout(state.probeTimer)
    state.probeTimer = undefined
  }
  cancelRetry(state)
}

// discovery resources tracked for the aggregated cleanup (same pattern as
// AuthResources): transform disposer, event iterator + its consumer task, and
// the state carrying the inflight promise, the probe/retry timers and the
// generation counter (invalidated on cleanup by a final bump).
export interface DiscoveryResources {
  state: DiscoveryState | undefined
  disposeTransform: (() => Promise<void>) | undefined
  eventIterator: AsyncIterator<ServerEvent, unknown, unknown> | undefined
  eventTask: Promise<void> | undefined
}

export function createDiscoveryResources(): DiscoveryResources {
  return {
    state: undefined,
    disposeTransform: undefined,
    eventIterator: undefined,
    eventTask: undefined,
  }
}

// Empty runtime efforts leave bundled variants intact; a nonempty list replaces them in runtime order.
// A defined baseline effort is forwarded unchanged through model.settings.effort.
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

  model.variants = runtimeModel.runtimeEfforts.map((effort) => ({ id: effort as Model.VariantID, settings: effortSettings(effort) }))
}

// Seed bundled metadata before discovery; a successful inventory is authoritative, including an empty one.
export function applyProviderSnapshot(editor: ProviderEditor, state: DiscoveryState): void {
  editor.add({ info: { id: KIRO_PROVIDER_ID as Provider.ID, name: KIRO_INTEGRATION_NAME,
    integrationID: KIRO_INTEGRATION_ID as Integration.ID, package: KIRO_PROVIDER_PACKAGE, activation: "auto",
    settings: { ...editor.get(KIRO_PROVIDER_ID)?.provider.settings } },
    models: bundledModelInfos(KIRO_PROVIDER_ID as Provider.ID) })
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
      applyEfforts(entry, model)
    })
  }
}

function applyProviderSettings(
  editor: ProviderEditor,
  state: DiscoveryState,
): void {
  editor.update(KIRO_PROVIDER_ID, (provider: MutableProvider) => {
    const { contextWindows: _windowMap, trustAllTools: _blanketTrust, ...settings } = provider.settings ?? {}
    provider.name = KIRO_INTEGRATION_NAME
    provider.integrationID = KIRO_INTEGRATION_ID as Integration.ID
    provider.package = KIRO_PROVIDER_PACKAGE
    provider.settings = {
      ...settings,
      cwd: state.cwd,
      agent: state.options.agent,
      mcpTimeout: state.options.mcpTimeout,
      ...(state.options.engine !== undefined ? { engine: state.options.engine } : {}),
      ...(state.options.stall !== undefined ? { stall: state.options.stall } : {}),
    }
  })
}

// discovery operation factory. The returned `discover(reason)`:
// 1. re-checks `connection.active("kiro")` — not active → cancel any pending
//    retry, clear snapshot, bump generation (invalidates in-flight
//    completions), reload
// 2. coalesces onto an existing in-flight discovery
// 3. runs `listModels({ cwd, engine })` under a captured generation token, bounded by
//    DISCOVERY_TIMEOUT_MS
// 4. validates unique case-sensitive modelIds; duplicates/exceptions → keep
//    previous snapshot, no reload of partial data (fail open)
// 5. discards stale completions (`gen !== state.generation`) silently
// 6. atomically replaces the snapshot, then reloads (outside the transform)
//
// Retry invariant. A failed or timed-out probe schedules the next attempt
// after RETRY_BACKOFF_MS[attempt]. The oracle for every attempt is the pair
// `connection.active("kiro")` + `gen === state.generation`, read immediately
// before the attempt runs (and re-read after the `connection.active` await).
// Either check failing ends the chain silently: the plugin keeps working
// without a runtime inventory and nothing is thrown out of setup or the event
// consumer. The chain is also ended by backoff exhaustion (after the last
// step) and by cleanup (timer cleared). A new discover() cancels the pending
// retry before it starts its own probe, so at most one attempt chain exists
// per location at any time. Every failure and timeout is reported on stderr
// with the `[opencode-kiro]` prefix; a stale failure (superseded generation)
// is not reported because its outcome no longer matters.
export function createDiscover(
  context: Plugin.Context,
  state: DiscoveryState,
): (reason: string) => Promise<void> {
  const connectionKey = (value: unknown): string | undefined => {
    if (typeof value !== "object" || value === null) return undefined
    const connection = value as { type?: unknown; id?: unknown; name?: unknown }
    if (connection.type === "credential" && typeof connection.id === "string") return `credential:${connection.id}`
    if (connection.type === "env" && typeof connection.name === "string") return `env:${connection.name}`
    return undefined
  }
  const ready = () => state.startup?.({ kind: "ready", ...(state.snapshot === undefined ? {} : { models: state.snapshot }) })
  // apply one probe result: stale or duplicate-id results leave the previous
  // snapshot untouched. A result for the current generation also makes any
  // pending retry redundant.
  async function publish(gen: number, discovered: readonly ModelWithEfforts[]): Promise<void> {
    // stale: logout, a newer discovery or cleanup bumped the generation mid-flight
    if (gen !== state.generation) return
    // Re-read connection presence/identity before publication; mismatches refuse, while identity-less hosts retain generation checks.
    const expected = state.connectionKey
    const active = await context.integration.connection.active(KIRO_INTEGRATION_ID)
    if (gen !== state.generation) return
    if (!active || (expected !== undefined && connectionKey(active) !== expected)) {
      state.startup?.({ kind: "failed", error: new Error(active ? "Kiro account changed during startup; retry this message." : "Not logged in. Run 'kiro-cli login' and connect Kiro.") })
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
    if (gen === state.generation) state.startup?.({ kind: "ready", models: discovered })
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
      }, DISCOVERY_TIMEOUT_MS)
      state.probeTimer = timer
      const settle = (): void => {
        clearTimeout(timer)
        if (state.probeTimer === timer) state.probeTimer = undefined
      }
      probe.then(settle, settle)
    })
  }

  async function runDiscovery(gen: number, attempt: number): Promise<void> {
    try {
      const { listModels } = await import("kiro-acp-ai-provider")
      const probe = (async () => {
        const resolved = state.options.engine === undefined ? await resolveDiscoveryEngine(state.cwd) : undefined
        if (resolved && gen === state.generation) state.reportEngine?.(resolved)
        const engine = state.options.engine ?? resolved?.engine
        const options = {
          cwd: state.cwd,
          ...(engine === undefined ? {} : { engine }),
        } satisfies ListModelsOptions
        return listModels(options)
      })()
      const discovered = await Promise.race([probe, probeDeadline(gen, probe)])
      await publish(gen, discovered)
    } catch (error) {
      // superseded mid-flight: the outcome no longer matters, stay silent
      if (gen !== state.generation) return
      const terminal = isEngineRefusal(describeError(error)) || isNotLoggedInMessage(error)
      const delay: number | undefined = terminal ? undefined : RETRY_BACKOFF_MS[attempt]
      if (terminal) state.startup?.({ kind: "failed", error })
      else if (state.snapshot !== undefined || delay === undefined) ready()
      else state.startup?.({ kind: "pending", nonFinalFailure: !(error instanceof DiscoveryDeadlineError) })
      const next =
        delay === undefined ? "giving up until the next credential change" : `retrying in ${delay / 1000}s`
      console.error(
        `${LOG_PREFIX} model discovery failed for ${state.cwd} (attempt ${attempt + 1}/${RETRY_BACKOFF_MS.length + 1}): ${describeError(error)}; ${next}`,
      )
      if (delay !== undefined) scheduleRetry(gen, attempt + 1, delay)
    }
  }

  // start one probe under a fresh generation and track it as the in-flight
  // discovery other callers coalesce onto
  function start(attempt: number): Promise<void> {
    const gen = ++state.generation
    if (state.snapshot === undefined) state.startup?.({ kind: "pending" })
    else ready()
    const run = runDiscovery(gen, attempt).finally(() => {
      if (state.inflight === run) state.inflight = undefined
    })
    state.inflight = run
    return run
  }

  function scheduleRetry(gen: number, attempt: number, delay: number): void {
    cancelRetry(state)
    state.retryTimer = setTimeout(() => {
      state.retryTimer = undefined
      void retry(gen, attempt).catch(() => {})
    }, delay)
  }

  // one retry tick: both oracle reads happen here, the second one after the
  // `connection.active` await so a logout or a newer discovery that landed
  // during the await still ends the chain
  async function retry(gen: number, attempt: number): Promise<void> {
    if (gen !== state.generation) return
    const active = await context.integration.connection.active(KIRO_INTEGRATION_ID)
    if (!active || gen !== state.generation) return
    await start(attempt)
  }

  return async function discover(_reason: string): Promise<void> {
    const active = await context.integration.connection.active(KIRO_INTEGRATION_ID)
    if (!active) {
      state.startup?.({ kind: "invalidated" })
      state.startup?.({ kind: "failed", error: new Error("Not logged in. Run 'kiro-cli login' and connect Kiro.") })
      clearDiscoveryTimers(state)
      state.generation += 1
      state.inflight = undefined
      state.snapshot = undefined
      state.connectionKey = undefined
      await context.provider.reload()
      return
    }

    const key = connectionKey(active)
    if (state.connectionKey !== undefined && key !== state.connectionKey) {
      state.startup?.({ kind: "invalidated" })
      state.generation += 1
      clearDiscoveryTimers(state)
      state.inflight = undefined
      state.snapshot = undefined
    }
    state.connectionKey = key

    if (state.inflight !== undefined) {
      if (state.snapshot === undefined) state.startup?.({ kind: "pending" })
      else ready()
      return state.inflight
    }

    // a fresh chain supersedes any pending retry of the previous one
    cancelRetry(state)
    return start(0)
  }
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
function isKiroCredentialEvent(event: ServerEvent): boolean {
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

  // Current hosts include integrationID; legacy empty payloads still trigger an active-connection check.
  // A present foreign integration never triggers Kiro discovery.
  if (type !== "credential.updated") return false
  const data = (event as { data?: { integrationID?: unknown } }).data
  return data?.integrationID === undefined || data.integrationID === KIRO_INTEGRATION_ID
}

// setup-owned event consumer: filters the credential events for Kiro and runs
// a discovery. Login/logout is never inferred from the event — discover()
// re-checks `connection.active`. Never rejects (cleanup awaits this task).
//
// The discovery is started without awaiting it so the loop returns to the
// iterator immediately. A login emits several credential events in quick
// succession; while the first probe is in flight, the events that follow
// coalesce onto it inside discover(), so one login yields one probe per
// location. Awaiting here instead would serialize the events and run one probe
// per event.
async function consumeEvents(
  iterator: AsyncIterator<ServerEvent, unknown, unknown>,
  discover: (reason: string) => Promise<void>,
): Promise<void> {
  try {
    while (true) {
      const result = await iterator.next()
      if (result.done) return
      const event = result.value
      if (isKiroCredentialEvent(event)) {
        // discovery failures must not kill the event loop
        void discover(event.type).catch(() => {})
      }
    }
  } catch {
    // subscription ended (cleanup called return()) or transport error
  }
}

// register the provider transform + event consumer and kick off one coalesced
// initial discovery when Kiro is already connected and `options.discover` is
// not false. Returns one disposer that invalidates pending generations, clears
// the probe/retry timers, stops/awaits the event consumer, and unregisters the
// transform. An in-flight `listModels` has no documented cancellation — it is
// not awaited; the final generation bump guarantees its completion is
// discarded.
export async function registerDiscovery(
  context: Plugin.Context,
  resources: DiscoveryResources,
  options: KiroPluginOptions,
  reportEngine?: (status: EngineStatus) => void,
  startup?: (state: StartupState) => void,
): Promise<() => Promise<void>> {
  // per-location cwd from a public location-bearing response — never
  // process.cwd() at module load, and never a plugin option
  const { location } = await context.integration.list()
  const state: DiscoveryState = {
    cwd: location.directory,
    options,
    reportEngine,
    startup,
    routeBeforeDiscovery: await supportsEngineStatus(),
    snapshot: undefined,
    generation: 0,
    inflight: undefined,
    probeTimer: undefined,
    retryTimer: undefined,
  }
  resources.state = state

  const discover = createDiscover(context, state)

  const registration = await context.provider.transform((editor) =>
    applyProviderSnapshot(editor, state),
  )
  resources.disposeTransform = registration.dispose

  const iterator = context.event.subscribe()[Symbol.asyncIterator]()
  resources.eventIterator = iterator
  resources.eventTask = consumeEvents(iterator, discover)

  // setup kick-off: one coalesced discovery, fire-and-forget so setup does
  // not block on model listing; discover() never rejects past this guard.
  // `discover: false` gates only this setup-time kick-off — the event-driven
  // path (consumeEvents → discover) stays live so a user who logs in later
  // still gets models.
  if (options.discover && (await context.integration.connection.active(KIRO_INTEGRATION_ID))) {
    void discover("setup").catch(() => {})
  } else if (!options.discover) startup?.({ kind: "ready" })
  else startup?.({ kind: "failed", error: new Error("Not logged in. Run 'kiro-cli login' and connect Kiro.") })

  return async () => {
    // final bump: any in-flight discovery completion becomes stale. The bump
    // alone would leave a scheduled retry or probe deadline pending (fired as
    // a no-op later), so the timers are cleared explicitly.
    state.generation += 1
    clearDiscoveryTimers(state)

    const errors: unknown[] = []

    const eventIterator = resources.eventIterator
    resources.eventIterator = undefined
    if (eventIterator?.return !== undefined) {
      try {
        await eventIterator.return()
      } catch (error) {
        errors.push(error)
      }
    }

    const eventTask = resources.eventTask
    resources.eventTask = undefined
    if (eventTask !== undefined) await eventTask // never rejects

    const disposeTransform = resources.disposeTransform
    resources.disposeTransform = undefined
    if (disposeTransform !== undefined) {
      try {
        await disposeTransform()
      } catch (error) {
        errors.push(error)
      }
    }

    if (errors.length > 0) throw new AggregateError(errors, "kiro discovery cleanup failures")
  }
}
