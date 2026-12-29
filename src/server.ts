// Server plugin: setup composition. Registers the engine, startup and stall notices, the
// Integration/auth flow, the provider transform + discovery lifecycle, the logout
// detector, the retry guard, tool cancellation, the AISDK hooks and the interrupt
// listener over one per-location ServerState with an aggregated cleanup
// (src/server/lifecycle.ts).
//
// Installed-types note: `@opencode/plugin` (root promise export) namespaces its
// types as `Plugin.Plugin` / `Plugin.Context` / `Plugin.Cleanup` via
// `export * as Plugin from "./plugin.js"`.
import type { Plugin } from "@opencode/plugin"
import { registerAisdkHook } from "./server/aisdk.js"
import { registerAuth } from "./server/auth.js"
import { createChatDeletion } from "./server/chat-deletion.js"
import { KIRO_PROVIDER_ID, type KiroPluginOptions, registerDiscovery } from "./server/discovery.js"
import { registerInterruptCancellation } from "./server/interrupt.js"
import { createEngineProbe, createEngineReporter } from "./server/engine.js"
import { createStartupQueue } from "./server/startup.js"
import { createStallReporter } from "./server/stall.js"
import { createStartupReporter } from "./server/startup-notice.js"
import { createHostTurns, registerToolCancellation } from "./server/tool-cancellation.js"
import { registerToolEnvironment } from "./server/tool-environment.js"
import { buildCleanup, createServerState } from "./server/lifecycle.js"
import { createLogoutDetector, registerLogoutDetector } from "./server/logout.js"
import { createRetryGuard, registerRetryGuard } from "./server/retry.js"

// Plugin options apply to configured npm and local-directory plugins;
// bundled/builtin plugins receive {}.
// Some hosts omit `context.options` entirely, so the ?? {} guard at the call
// site is required. No `cwd` option by design — the per-location
// integration.list() derivation is strictly better (discovery.ts).
//
// Options: `agent` (default "opencode"), `mcpTimeout` (default
// 45, must be a positive finite number of minutes), `discover` (default true),
// and `stall` (no default: the SDK's stall watchdog defaults apply when it is
// absent). `stall` is an object with optional `afterMs` (finite number >= 0,
// where 0 disables the watchdog) and `live` ("tui" | "reasoning" | "off");
// "tui" is the default, removed before the SDK (aisdk.ts). A `stall` with any valid
// member replaces the whole `stall` of the provider settings. Invalid members are dropped
// individually and an object left empty is treated as absent. Type-invalid values fall back to the defaults and unknown keys are
// ignored silently (fail open). `trustAllTools` is not exposed.
// `engine` accepts "v2" or "v3"; unset leaves selection to the SDK.
function resolveOptions(raw: Record<string, unknown>): KiroPluginOptions {
  if (Object.hasOwn(raw, "engine") && raw.engine !== "v2" && raw.engine !== "v3") {
    console.error('[opencode-kiro] invalid engine option; expected "v2" or "v3"; using the SDK default')
  }
  const stall = resolveStall(raw.stall)
  return {
    agent: typeof raw.agent === "string" && raw.agent !== "" ? raw.agent : "opencode",
    mcpTimeout:
      typeof raw.mcpTimeout === "number" && Number.isFinite(raw.mcpTimeout) && raw.mcpTimeout > 0
        ? raw.mcpTimeout
        : 45,
    discover: typeof raw.discover === "boolean" ? raw.discover : true,
    ...(raw.engine === "v2" || raw.engine === "v3" ? { engine: raw.engine } : {}),
    ...(stall !== undefined ? { stall } : {}),
  }
}

// `stall` option validation (@since 0.5.0-beta.5). Only a plain object is
// accepted; each member is kept only when it is valid, so a
// partially valid object still forwards its valid members. Returns undefined
// when nothing valid remains, which keeps the key out of the provider settings.
function resolveStall(raw: unknown): KiroPluginOptions["stall"] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined
  const { afterMs, live } = raw as Record<string, unknown>
  const stall: NonNullable<KiroPluginOptions["stall"]> = {}
  if (typeof afterMs === "number" && Number.isFinite(afterMs) && afterMs >= 0) stall.afterMs = afterMs
  if (live === "tui" || live === "off" || live === "reasoning") stall.live = live
  return Object.keys(stall).length > 0 ? stall : undefined
}

// setup order: resolve plugin options -> build per-location state ->
// registerToolEnvironment (hides KIRO_API_KEY from shell commands and MCP
// servers; first, so it applies before those servers start, unless the host
// still has to install the plugin) -> engine,
// startup and stall notices (RPC for the TUI) -> registerAuth (Integration `kiro` + its connect methods; the transform also
// publishes the logout stage) -> registerDiscovery (captures cwd from
// integration.list().location, publishes the bundled models, listens for
// credential events and, unless `discover` is false, starts one discovery that
// waiting requests follow; without a login it fails them at once) -> registerLogoutDetector (provider-scoped
// `context` session hook probing kiro-cli's auth state while a login is
// connected, and a credential event listener that drops an outdated flag) -> registerRetryGuard
// (provider-scoped `retry` session hook that stops retries of failures another
// attempt cannot fix) -> registerToolCancellation (tool hooks matching Kiro's
// cancellations to host calls) -> registerAisdkHook (plugin-owned createKiroAcp
// provider, whose requests go through the startup queue) ->
// registerInterruptCancellation (event listener that releases ended tool calls,
// cancels Kiro turns the user stopped and deletes the Kiro sessions of deleted
// chats; last, so cleanup stops it before the providers) -> return the one
// aggregated, idempotent cleanup.
//
// The logout detector is built before registerAuth because the login flow
// reports its authenticated observations to it; the detector's own hook is
// registered afterwards and its disposer joins the same ordered list.
//
// Failure path: if any registration throws mid-setup, the partial cleanup runs
// over the disposers registered so far (no leaked registrations) and the
// original setup error is rethrown; cleanup failures during that unwind are
// swallowed so they cannot mask it.
const plugin: Plugin.Plugin = {
  id: "kiro",
  // The host discovers the TUI half from this package's `./tui` export.
  async setup(context: Plugin.Context): Promise<Plugin.Cleanup> {
    // `PluginOptions` is a loose Readonly<Record<string, any>> in the installed
    // d.ts; the runtime typeof checks in resolveOptions are the real guard
    const options = resolveOptions((context.options ?? {}) as Record<string, unknown>)
    const state = createServerState()
    const engineProbe = createEngineProbe()
    const statusProbe = options.discover ? undefined : engineProbe
    const engine = createEngineReporter(context, { engine: options.engine, probe: statusProbe })
    const startupNotice = createStartupReporter(context)
    const stalls = createStallReporter(context, () => state.discovery.state?.cwd)
    state.aisdk.stalled = stalls.report
    state.aisdk.forgetModels = () => state.discovery.forgetModels?.()
    state.discovery.connected = (account) => state.aisdk.connected?.(account)
    const turns = createHostTurns()
    const startup = createStartupQueue(startupNotice.report, turns, () => state.discovery.startupSource)
    state.aisdk.accountChanged = () => { state.discovery.dropModels?.(); startup.recover() }
    const disposeState = buildCleanup(state)
    const cleanup = () => { stalls.dispose(); startupNotice.dispose(); startup.dispose(); engine.dispose(); return disposeState() }
    const logoutDetector = createLogoutDetector(state.logout, {
      context,
      reload: () => context.integration.reload(),
    })

    try {
      state.disposers.push(await registerToolEnvironment(context))
      state.disposers.push(await engine.register())
      state.disposers.push(await startupNotice.register())
      state.disposers.push(await stalls.register())
      state.disposers.push(
        await registerAuth(context, state.auth, state.logout, () => logoutDetector.noteAuthenticated()),
      )
      state.disposers.push(
        await registerDiscovery(context, state.discovery, options, engine.report, startup.update, engineProbe),
      )
      state.disposers.push(await registerLogoutDetector(context, logoutDetector, KIRO_PROVIDER_ID))
      const retryGuard = createRetryGuard({ wasInterrupted: turns.wasInterrupted })
      state.disposers.push(await registerRetryGuard(context, retryGuard, KIRO_PROVIDER_ID))
      state.disposers.push(await registerToolCancellation(context, state.aisdk, turns))
      state.disposers.push(await registerAisdkHook(context, state.aisdk, options, engine, (id) =>
        state.discovery.state?.snapshot?.some((model) => model.modelId === id), startup))
      state.disposers.push(registerInterruptCancellation(context, state.aisdk, turns, startup.interrupt, createChatDeletion(state.aisdk)))
    } catch (error) {
      await Promise.resolve(cleanup()).catch(() => {})
      throw error
    }

    return cleanup
  },
}

// default export drives opencode's plugin loader via the `./server` exports
// subpath. The exports map deliberately has no "." key, so there is no root
// fallback.
export default plugin

// named export, same reference as the default so the two can't drift (kept for backward compatibility)
export const KiroAuthPlugin = plugin
