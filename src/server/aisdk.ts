// AISDK `sdk` + `language` hooks: one plugin-owned Kiro provider per account
// and distinct configuration, shared across effort variants.
//
// The host may already have populated `event.sdk` with an unowned provider, so
// the `sdk` hook always overwrites it with its own `createKiroAcp(settings)`
// instance. The host also injects a non-serializable `fetch` into
// `event.options`, so settings are allowlist-sanitized before keying, and the
// same sanitized object reaches the factory. `effort`/`efforts` stay out of
// the settings so one provider serves every effort; effort travels per request
// through the `language` hook's `languageModel(id, { effort })` override. Every
// owned instance is `shutdown()` exactly once, when another account is connected
// (provider-handover.ts) or from the aggregated cleanup.
// The SDK import stays lazy so dist/server.js loads under plain Node.
import { createHash } from "node:crypto"
import type { Model, Plugin } from "@opencode/plugin"
import type {
  ACPClientOptions, KiroACPModelOverrides, KiroACPProvider, KiroACPProviderSettings,
} from "kiro-acp-ai-provider"
// NAMED import on purpose: esbuild converts top-level JSON properties into
// named exports and tree-shakes the rest, so dist/server.js inlines only the
// version string (a default import would inline the whole package.json,
// including dependency names the packaging tests reject).
import { version as PKG_VERSION } from "../../package.json"
import { accountEnv, KIRO_API_KEY, type KiroAccount, requestedAccount, verifyAccount } from "./account.js"
import { guardAccount } from "./api-key.js"
import { KIRO_PROVIDER_ID, type KiroPluginOptions, UNKNOWN_CONTEXT } from "./discovery.js"
import { settleWithin, STOP_WAIT_MS } from "./deadline.js"
import { observeEngineModel, type EngineReporter, type EngineStatus } from "./engine.js"
import { BUNDLED_KIRO_MODELS } from "./kiro-models.js"
import type { StallEvent } from "./stall.js"
import { createHandover } from "./provider-handover.js"
import { cancelled, modelUnavailable, type RequestGate } from "./startup.js"

// bare package name — core normalizes `Provider.Info.package`
// ("aisdk:kiro-acp-ai-provider") to the package name for the SDK event
export const KIRO_SDK_PACKAGE = "kiro-acp-ai-provider"

// process-constant client identification forwarded to kiro-cli's ACP
// initialize (KiroACPProviderSettings.clientInfo). Never per-request or
// timestamp-like, so it participates in the cache key harmlessly. The version
// is inlined from package.json at build time (tsup/esbuild JSON import), so
// dist/server.js stays free of runtime file reads.
const CLIENT_INFO = { name: "opencode-kiro", version: PKG_VERSION } as const

// structural mirror of the installed d.ts `AISDKHooks["sdk"]` event
// (dist/promise/aisdk.d.ts) — AISDKHooks is not exported from the package
// root, so a local alias that stays assignable to it is kept here.
type SdkHookEvent = {
  readonly model: Model.Info
  readonly package: string
  readonly options: Record<string, unknown>
  sdk?: unknown
}

// structural mirror of the installed d.ts `AISDKHooks["language"]` event
// (dist/promise/aisdk.d.ts) — same local-alias pattern as SdkHookEvent.
// `language` is typed `unknown` here (host: LanguageModelV3) so this module
// does not import @ai-sdk/provider types directly.
type LanguageHookEvent = {
  readonly model: Model.Info
  readonly sdk: unknown
  readonly options: Record<string, unknown>
  language?: unknown
}

// aisdk resources tracked for the aggregated cleanup (same pattern as
// AuthResources/DiscoveryResources): hook registration disposers (sdk +
// language, in registration order), the owned provider registry (each
// instance shut down exactly once), and the reuse cache keyed by a stable
// sanitized-settings key (per setup = per location, so the location component
// of the cache key is implicit).
export interface AisdkResources {
  closed: boolean
  ownedSdks: Set<KiroACPProvider>
  cache: Map<string, KiroACPProvider>
  disposeHooks: Array<() => Promise<void>>
  toolCancelled?: (callId: string) => void
  stalled?: (event: StallEvent) => boolean | Promise<boolean>
  /** Replaces the providers of every other account than the one now connected. */
  connected?: (account: KiroAccount) => void
  /** Whether a provider was replaced because another account was connected. */
  replaced?: (sdk: KiroACPProvider) => boolean
  forgetModels?: () => void
  /** Called when a request shows another account before discovery has noticed it. */
  accountChanged?: () => void
}

export function createAisdkResources(): AisdkResources {
  return {
    closed: false,
    ownedSdks: new Set(),
    cache: new Map(),
    disposeHooks: [],
  }
}

// accept the normalized bare name and (defensively) the raw `aisdk:`-prefixed
// provider value, in case a future core stops normalizing before the event
function isKiroPackage(pkg: string): boolean {
  return pkg === KIRO_SDK_PACKAGE || pkg === `aisdk:${KIRO_SDK_PACKAGE}`
}

// Allowlist of KiroACPProviderSettings keys the factory consumes (installed
// d.ts). Excluded on purpose:
//  - effort / efforts: carried per-request via the language hook's
//    KiroACPModelOverrides — including them in the settings/key would defeat
//    provider sharing across efforts.
//  - onPermission: function-valued (unkeyable) and never set by the provider transform.
//  - everything else (e.g. the host-injected `fetch`): not consumed by
//    createKiroAcp — dropping unknown keys is the allowlist's point.
// The `satisfies` clause is the compile pin: an SDK key rename breaks the
// build here.
const SETTINGS_ALLOWLIST = [
  "cwd",
  "model",
  "agent",
  "agentPrompt",
  "env",
  "clientInfo",
  "sessionId",
  "contextWindow",
  "mcpTimeout",
  "stall",
  "engine",
] as const satisfies readonly (keyof KiroACPProviderSettings)[]

// pick the allowlisted keys present on the event options (skip undefined).
// The returned object is used for both the cache key and the `createKiroAcp`
// argument, so key and factory input can never diverge; a connected API key
// is added to `env` afterwards and enters the cache key only as a hash. User
// and project configuration can add to these values, so the hook takes `engine` and
// `agent` from the plugin options instead.
function sanitizeSettings(options: Record<string, unknown>): Record<string, unknown> {
  const settings: Record<string, unknown> = {}
  for (const key of SETTINGS_ALLOWLIST) {
    const value = key === "stall" ? sdkStall(options[key]) : options[key]
    if (value !== undefined) settings[key] = value
  }
  return settings
}

// `live: "tui"` is this plugin's own default; the SDK knows only "reasoning" and "off".
function sdkStall(value: unknown): unknown {
  if ((value as { live?: unknown } | null | undefined)?.live !== "tui") return value
  const { live: _live, ...stall } = value as Record<string, unknown>
  return Object.keys(stall).length > 0 ? stall : undefined
}

const isWindow = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0

// JSON-safe = only null/boolean/number/string and arrays/plain objects
// thereof. Function or exotic-object identities cannot be represented in a
// string key — never JSON-stringify those.
function isJsonSafe(value: unknown): boolean {
  if (value === null) return true
  const kind = typeof value
  if (kind === "string" || kind === "number" || kind === "boolean") return true
  if (Array.isArray(value)) return value.every(isJsonSafe)
  if (kind === "object") {
    const proto: unknown = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return false
    return Object.values(value as Record<string, unknown>).every(isJsonSafe)
  }
  return false
}

// deterministic stringify (sorted keys) — only ever called on JSON-safe data
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`)
    return `{${entries.join(",")}}`
  }
  return JSON.stringify(value)
}

// stable cache key for the sanitized+merged settings. Allowlisted values are
// JSON-safe by construction, so the key is defined for every production
// event; the isJsonSafe check is defense in depth — if a non-JSON-safe value
// ever slips through the allowlist, the undefined key makes the hook create
// and track a distinct owned instance instead of incorrectly reusing one
// (functions/exotic identities cannot be keyed).
export function stableSettingsKey(settings: Record<string, unknown>): string | undefined {
  return isJsonSafe(settings) ? stableStringify(settings) : undefined
}

// register the `sdk` + `language` hooks; returns one disposer that
// unregisters both hooks and shuts down every owned provider exactly once,
// attempting all even if some fail (combined AggregateError).
export async function registerAisdkHook(
  context: Plugin.Context,
  resources: AisdkResources,
  options: KiroPluginOptions,
  engine?: Pick<EngineReporter, "observe" | "succeeded">,
  modelListed: (id: string) => boolean | undefined = () => undefined,
  startup?: { wrap<T>(model: T, id: string, ownEnv?: boolean, gate?: RequestGate): T },
): Promise<() => Promise<void>> {
  let warned = false
  const handover = createHandover(resources.ownedSdks, resources.cache, () => resources.forgetModels?.())
  resources.connected = handover.connected
  resources.replaced = (sdk) => handover.of(sdk)?.gone !== undefined
  // providerID scoping per installed d.ts ModelHookOptions
  // (dist/promise/registration.d.ts): the hooks only fire for the kiro
  // provider. The isKiroPackage guard stays as defense in depth.
  const sdkRegistration = await context.aisdk.hook(
    "sdk",
    async (event: SdkHookEvent) => {
      if (!isKiroPackage(event.package)) return
      if (resources.closed) throw cancelled()

      // sanitize before keying: the host spreads model settings into
      // event.options and injects `fetch`; only the allowlisted subset plus
      // the constant clientInfo may configure a provider, and the key derives
      // from that same merged object.
      const { engine: otherEngine = options.engine, agent = options.agent, ...sanitized } =
        sanitizeSettings(event.options)
      if (!warned && (otherEngine !== options.engine || agent !== options.agent)) {
        warned = true
        console.error("[opencode-kiro] ignoring engine/agent from provider or model settings; set them in the plugin options")
      }
      const account = await requestedAccount(context, event.options.apiKey)
      if (handover.differs(account)) {
        // A request without a key is no proof that the key in use was disconnected.
        if (account.type === "login") await verifyAccount(context, account, () => true)
        // First, so that the reload below no longer offers the former account's models.
        resources.accountChanged?.()
        handover.connected(account)
      }
      const env = accountEnv(account, sanitized.env)
      const settings = { ...sanitized, agent: options.agent, clientInfo: CLIENT_INFO, ...(env && { env }),
        ...(options.engine === undefined ? {} : { engine: options.engine }) }
      const key = stableSettingsKey(account.type === "login" ? settings : { ...settings,
        env: { ...env, [KIRO_API_KEY]: createHash("sha256").update(account.key).digest("hex") } })
      let sdk = key === undefined ? undefined : resources.cache.get(key)
      if (sdk === undefined) {
        const { createKiroAcp } = await import("kiro-acp-ai-provider")
        // Recheck disposal and the cache after import to avoid duplicate providers.
        if (resources.closed) throw cancelled()
        sdk = key === undefined ? undefined : resources.cache.get(key)
        if (sdk === undefined) {
          sdk = createKiroAcp(settings as KiroACPProviderSettings)
          resources.ownedSdks.add(sdk)
          const owner = handover.add(sdk, { account, env, checked: new Set() })
          const observable = sdk as KiroACPProvider & {
            onToolCallCancelled?: (listener: (callId: string) => void) => () => void
            onStall?: (listener: (event: StallEvent) => boolean | Promise<boolean>) => () => void
          }
          if (typeof observable.onToolCallCancelled === "function") {
            owner.unsubscribe.push(observable.onToolCallCancelled((callId) => { if (!owner.stopping) resources.toolCancelled?.(callId) }))
          }
          const live = (sanitized.stall as { live?: unknown } | null | undefined)?.live
          if (typeof observable.onStall === "function" && live !== "reasoning" && live !== "off") {
            // A notice that is already shown has to end, also for a replaced provider.
            owner.unsubscribe.push(observable.onStall((event) =>
              owner.gone && event.state !== "end" ? false : resources.stalled?.(event) ?? false))
          }
          if (key !== undefined) resources.cache.set(key, sdk)
        }
      }

      // always assign, even when the host already populated it with an
      // unowned provider
      event.sdk = sdk
    },
    { providerID: KIRO_PROVIDER_ID },
  )
  resources.disposeHooks.push(sdkRegistration.dispose)

  // the host calls the language hook after the sdk hook with the resolved
  // `event.sdk`, so the owned provider is always the receiver. Per-request
  // effort travels here as a KiroACPModelOverrides override.
  let languageRegistration: Awaited<ReturnType<typeof context.aisdk.hook>>
  try {
    languageRegistration = await context.aisdk.hook(
      "language",
      async (event: LanguageHookEvent) => {
        // effort arrives via the host's variant-settings overlay on
        // event.options. String-guard only: the SDK's own precedence
        // (override, then per-model, then provider-level) handles the
        // settings-level efforts, so no further fallback is needed here.
        const effort = typeof event.options.effort === "string" ? event.options.effort : undefined
        // String(...) coercion local to this module on purpose: the branded
        // Model.ID reads as a plain string at runtime, and discovery.ts's
        // asString helper is private (non-exported).
        const id = String(event.model.modelID)
        // Invalid windows leave the SDK's context default intact.
        const configured = (event.options.contextWindows as Record<string, unknown> | null | undefined)?.[id]
        const limit = event.model.limit?.context
        // Kiro reports usage as a share of its own window; OpenCode's limit may be lower.
        const bundled = BUNDLED_KIRO_MODELS.find((model) => model.id === id)
        // OpenCode's default for a missing limit; once a list has the model, only the user can have set it.
        const hostDefault = limit === 200_000 && event.model.limit?.output === 32_000 && !modelListed(id)
        const unknown = limit === UNKNOWN_CONTEXT || hostDefault
        const contextWindow = [configured, bundled?.context, unknown ? undefined : limit].find(isWindow)
        const overrides: KiroACPModelOverrides | undefined =
          effort === undefined && contextWindow === undefined ? undefined : {
            ...(effort === undefined ? {} : { effort }),
            ...(contextWindow === undefined ? {} : { contextWindow }),
          }
        const provider = event.sdk as KiroACPProvider
        const owner = handover.of(provider)
        const observe = (status: EngineStatus | undefined) => engine?.observe(provider, status)
        event.language = observeEngineModel(provider.languageModel(id, overrides), provider, observe, () => {
          // Recheck known membership at dispatch; unknown inventories defer to the SDK.
          if (modelListed(id) === false) throw modelUnavailable(id)
        }, () => engine?.succeeded(provider,
          { cwd: event.options.cwd, env: owner?.env ?? event.options.env } as Pick<ACPClientOptions, "cwd" | "env">))
        // Inside the queue, so the check is as fresh as the request.
        if (owner) event.language = guardAccount(event.language, context, owner,
          () => owner.gone !== undefined || handover.differs(owner.account))
        if (startup) event.language = startup.wrap(event.language, id, event.options.env !== undefined, owner && handover.gate(owner))
      },
      { providerID: KIRO_PROVIDER_ID },
    )
  } catch (error) {
    // no leaked sdk-hook registration when the second registration fails
    // mid-setup (registerAisdkHook has not returned its disposer yet)
    await sdkRegistration.dispose().catch(() => {})
    resources.disposeHooks.length = 0
    throw error
  }
  resources.disposeHooks.push(languageRegistration.dispose)

  return async () => {
    resources.closed = true
    // drain both lists before disposing so a second cleanup pass can never
    // dispose or shutdown() the same instance twice
    const disposeHooks = resources.disposeHooks.splice(0)
    const owned = Array.from(resources.ownedSdks)
    resources.ownedSdks.clear()
    resources.cache.clear()
    const errors = await settleWithin(STOP_WAIT_MS, "Kiro provider shutdown", [
      ...disposeHooks.map(async (dispose) => dispose()),
      ...owned.flatMap((sdk) => handover.of(sdk)!.unsubscribe.splice(0)).map(async (unsubscribe) => unsubscribe()),
      ...owned.map(handover.shutdown),
    ])

    if (errors.length > 0) throw new AggregateError(errors, "kiro aisdk cleanup failures")
  }
}
