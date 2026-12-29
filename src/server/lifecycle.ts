// Per-location server state + aggregated idempotent cleanup builder.
//
// One setup call = one location = one ServerState instance. Nothing in the
// server modules is module-global except pure helpers, constants and, shared
// through globalThis, the open stalls (stall.ts) and the open projects
// (logout.ts), from which each instance removes its own entries - the host
// may invoke setup once per location, and each invocation owns its resources.
//
// The state consolidates everything the auth, discovery, and aisdk modules
// track, via the typed resource records those modules own (kept nested rather
// than flattened so auth.ts/discovery.ts keep sole ownership of their fields):
// - cwd / snapshot / generation / inflight  -> discovery.state
// - stopEvents                              -> discovery
// - loginChild / pollTimer / cancelPoll     -> auth
// - stage / memo / follow-up timer          -> logout
// - ownedSdks                               -> aisdk
// - disposers                               -> registration disposers, in order
import type { Plugin } from "@opencode/plugin"
import { type AisdkResources, createAisdkResources } from "./aisdk.js"
import { type AuthResources, createAuthResources } from "./auth.js"
import { settleWithin, STOP_WAIT_MS } from "./deadline.js"
import { type DiscoveryResources, createDiscoveryResources } from "./discovery.js"
import { type LogoutState, createLogoutState } from "./logout.js"

// Leaves steps that wait for STOP_WAIT_MS themselves the time to report their errors.
const CLEANUP_MS = STOP_WAIT_MS + 500

export interface ServerState {
  auth: AuthResources
  discovery: DiscoveryResources
  logout: LogoutState
  aisdk: AisdkResources
  /** registration disposers pushed in setup order; cleanup starts them reversed */
  disposers: Array<() => void | Promise<void>>
  disposed: boolean
  /** the single cleanup promise; later cleanup calls return this same promise */
  cleanup: Promise<void> | undefined
}

export function createServerState(): ServerState {
  return {
    auth: createAuthResources(),
    discovery: createDiscoveryResources(),
    logout: createLogoutState(),
    aisdk: createAisdkResources(),
    disposers: [],
    disposed: false,
    cleanup: undefined,
  }
}

// attempt every disposer even if one fails. Each registered disposer already
// covers its own resource contract internally with the same attempt-all
// discipline: auth (kill login child, clear poll timer, settle pending poll,
// dispose the integration registration), discovery (final generation bump so
// pending discoveries are discarded, stop/await the event listener, dispose
// the provider transform, stop the engine probe), logout (cancel the follow-up timer, drop in-flight
// probe results, dispose the session hook registration), retry guard (dispose
// its session hook registration; it holds no other resource), tool
// cancellation (dispose its tool hooks), aisdk (dispose the hook registration,
// shutdown() each owned provider exactly once), interrupts (stop/await the
// event listener).
// Sub-AggregateErrors are flattened so the combined report lists every
// underlying failure once.
async function disposeAll(disposers: ReadonlyArray<() => void | Promise<void>>): Promise<void> {
  // Started together, in reverse order: the host may be killed before slow steps have ended.
  const steps = [...disposers].reverse().map(async (dispose) => dispose())
  const errors = (await settleWithin(CLEANUP_MS, "a cleanup step", steps))
    .flatMap((error) => error instanceof AggregateError ? error.errors : [error])
  if (errors.length > 0) throw new AggregateError(errors, "kiro server cleanup failures")
}

// aggregated idempotent cleanup: the first call marks the state disposed and
// builds/stores one cleanup promise that attempts every resource; later calls
// return that same promise, so each underlying resource is disposed at most
// once. Also used for the setup failure path (partial cleanup over whatever
// disposers were registered before the failure).
export function buildCleanup(state: ServerState): Plugin.Cleanup {
  return () => {
    if (state.cleanup !== undefined) return state.cleanup
    state.disposed = true
    state.cleanup = disposeAll(state.disposers)
    return state.cleanup
  }
}
