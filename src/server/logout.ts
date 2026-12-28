// Logout detection for a connected Kiro integration.
//
// A user who runs `kiro-cli logout` while opencode is open would otherwise
// only find out through a slow failing turn. The host fires the `context`
// session hook before every LLM step, so the plugin uses that beat to check
// kiro-cli's own answer with a fresh `verifyAuthAsync({ fresh: true })` probe
// and publishes the outcome on the kiro integration as
// `metadata.kiroLoggedOut = { stage, credentialIDs }`. The TUI reads that flag,
// offers to reconnect and removes the named logins; the host hides the models
// once the stale credentials are gone.
//
// Only a connected login is probed, with an API key in the environment emptied.
// The connection is read before and after each probe, so an answer that crossed
// a switch is dropped. Credentials belong to every project, so a negative
// counts only if kiro-cli gives it in each environment this server knows: its
// own and the `env` configured for the provider in any open project. A project
// that does not say which `env` it uses makes the answer inconclusive.
//
// The hook is a detect-and-signal channel: the LLM step is never delayed
// (probes are started and tracked, never awaited on the step path) and the
// hook callback never rejects.
//
// Stage machine, per location:
// - none: a definitive negative (installed, not authenticated, not
//   inconclusive) moves to `suspected` with one reload and schedules ONE
//   follow-up fresh probe after LOGOUT_FOLLOW_UP_MS; the follow-up is the
//   confirming sample, so step-driven probes pause while it is pending.
// - suspected: a definitive negative (the follow-up, or a later step probe)
//   moves to `confirmed` with one reload. An inconclusive follow-up keeps
//   `suspected` and reschedules the follow-up once; a second inconclusive
//   result gives up (no automatic credential removal) and step probes resume.
// - confirmed: negatives are no-ops; nothing is reloaded.
// - any stage: an authenticated result clears the flag (one reload when it
//   was set), cancels a pending follow-up, and memoizes for LOGOUT_MEMO_MS so
//   a healthy session costs at most one probe per minute per location.
// - any stage: a connected key, or a login the flag does not name, clears the
//   flag and cancels the follow-up without a probe. While flagged or probing, a
//   credential event triggers this read at once. With no connection left the
//   flag stays, because the TUI ignores the answer to its open dialog once the
//   flag is gone.
// - inconclusive results (whoami timed out or could not be spawned) never
//   advance the machine; a missing kiro-cli (`installed: false`) is a
//   different condition with its own guidance in the login flow and is ignored
//   here as well.
//
// Async discipline: every probe captures the state generation when it starts;
// after the await it acts only when the generation is unchanged and the state
// is not disposed. Every mutation bumps the generation, so a probe that
// crossed a login, a disposal or a newer transition is dropped silently.
//
// The SDK import stays lazy so dist/server.js loads under plain Node without
// touching kiro-acp-ai-provider at module import time.
import type { Plugin } from "@opencode/plugin"
import type { AuthStatus } from "kiro-acp-ai-provider"
import { accountEnv, connectedAccount, KIRO_API_KEY, loginEnv } from "./account.js"
import { type HostEvent, listenToHostEvents } from "./host-events.js"

/** an authenticated result suppresses further step probes for this long */
export const LOGOUT_MEMO_MS = 60_000
/** delay between the first negative and the confirming follow-up probe */
export const LOGOUT_FOLLOW_UP_MS = 6_000
/** how many times an inconclusive follow-up is rescheduled before giving up */
export const LOGOUT_FOLLOW_UP_RETRIES = 1

const LOG_PREFIX = "[opencode-kiro]"

// The integration's id; importing it from auth.ts would close an import cycle.
const KIRO_ID = "kiro"

export type LogoutStage = "none" | "suspected" | "confirmed"

/** shape published under `metadata.kiroLoggedOut` on the kiro integration */
export interface LogoutFlag {
  stage: Exclude<LogoutStage, "none">
  /** stored logins that may be removed; absent, and nothing is removed unasked, if the active one carries no id */
  credentialIDs?: string[]
}

export const LOGOUT_METADATA_KEY = "kiroLoggedOut"

// per-location detector state, owned by this module and stored on the
// ServerState so the auth transform can read the stage and the login flow
// can report an authenticated observation
export interface LogoutState {
  stage: LogoutStage
  /** stored logins found at the last transition, published with the flag */
  credentialIDs: string[] | undefined
  /** wall-clock instant until which step probes are skipped (authenticated memo) */
  memoUntil: number
  followUpTimer: NodeJS.Timeout | undefined
  /** true from scheduling the follow-up until its probe has been handled */
  followUpPending: boolean
  followUpRetriesLeft: number
  /** a step-driven probe is in flight */
  stepInflight: boolean
  /** bumped on every mutation; in-flight probes compare against it after their await */
  generation: number
  disposed: boolean
}

export function createLogoutState(): LogoutState {
  return {
    stage: "none",
    credentialIDs: undefined,
    memoUntil: 0,
    followUpTimer: undefined,
    followUpPending: false,
    followUpRetriesLeft: 0,
    stepInflight: false,
    generation: 0,
    disposed: false,
  }
}

/** the metadata value for the current stage, or undefined when not flagged */
export function logoutFlag(state: LogoutState): LogoutFlag | undefined {
  if (state.stage === "none") return undefined
  return { stage: state.stage, ...(state.credentialIDs && { credentialIDs: state.credentialIDs }) }
}

// write or strip `metadata.kiroLoggedOut` on an integration draft ref. The
// plugin-side IntegrationRef type carries only `id` and `name`, while the
// schema `Integration.Ref` the host materializes has an optional
// `metadata: Record<string, any>`; the cast below bridges that gap.
export function writeLogoutFlag(ref: { id: string; name: string }, state: LogoutState): void {
  const target = ref as { id: string; name: string; metadata?: Record<string, unknown> }
  const flag = logoutFlag(state)
  if (flag !== undefined) {
    target.metadata = { ...target.metadata, [LOGOUT_METADATA_KEY]: flag }
    return
  }
  if (target.metadata === undefined || !(LOGOUT_METADATA_KEY in target.metadata)) return
  const { [LOGOUT_METADATA_KEY]: _removed, ...rest } = target.metadata
  if (Object.keys(rest).length > 0) target.metadata = rest
  else delete target.metadata
}

export interface LogoutDetectorDeps {
  /** host whose active connection decides what is checked; without it every check is a login's */
  context?: Plugin.Context
  /** fresh auth probe; defaults to the SDK's `verifyAuthAsync({ fresh: true })` */
  probe?: (env?: Record<string, string>) => Promise<AuthStatus>
  /** publishes the flag change; the integration transform runs again inside */
  reload: () => Promise<void>
}

type LoginStatus = AuthStatus & { credentialIDs?: string[] }

export interface LogoutDetector {
  /** one LLM step for the kiro provider; returns synchronously */
  step(): void
  /** an authenticated observation from outside the detector (the login flow) */
  noteAuthenticated(): void
  /** a credential event; drops a flag that is not about the connection now active */
  noteConnection(): void
  /** cancel timers and drop every in-flight result */
  dispose(): void
}

async function defaultProbe(env?: Record<string, string>): Promise<AuthStatus> {
  const { verifyAuthAsync } = await import("kiro-acp-ai-provider")
  return verifyAuthAsync({ fresh: true, ...(env && { env }) })
}

// The host loads the plugin separately for each project, so a module variable would hold only its own. Each
// open project adds how to read the `env` configured for its provider.
type ReadEnv = () => Promise<unknown>
const openProjects = shareOpenProjects(Symbol.for("opencode-kiro.open-projects"))
// a configuration read that takes longer is no answer
const PROJECT_READ_MS = 2_000

function shareOpenProjects(key: symbol): Set<ReadEnv> {
  const found: unknown = Reflect.get(globalThis, key)
  if (found instanceof Set) return found
  const projects = new Set<ReadEnv>()
  // unlike an assignment, this does not throw for a read-only value
  Reflect.set(globalThis, key, projects)
  return projects
}

// unlike configuredEnv() it rejects if the host does not answer
async function readProjectEnv(context: Plugin.Context): Promise<unknown> {
  if (typeof context.provider.get !== "function") return undefined
  try {
    return (await context.provider.get({ providerID: KIRO_ID })).data.settings?.env
  } catch (error) {
    // a project without the provider has no environment for it
    if (describeError(error).startsWith("Provider not found")) return undefined
    throw error
  }
}

// undefined unless every open project answers in time
async function readOpenProjects(): Promise<unknown[] | undefined> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      Promise.all([...openProjects].map(async (read) => read())),
      new Promise<undefined>((resolve) => { timer = setTimeout(resolve, PROJECT_READ_MS, undefined) }),
    ])
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

const isLoggedOut = (status: AuthStatus) => status.installed && !status.inconclusive && !status.authenticated

// the other environments in which kiro-cli may have a login, without repeating
// `probed`; undefined if an open project does not say which one it uses
async function otherLoginEnvs(probed: Record<string, string> | undefined) {
  const envs = new Map<string, Record<string, string> | undefined>()
  const configured = await readOpenProjects()
  if (configured === undefined) return undefined
  for (const settings of [undefined, ...configured]) {
    const env = accountEnv({ type: "login" }, settings) ?? (settings as Record<string, string> | undefined)
    // an empty variable equals an unset one
    envs.set(JSON.stringify({ [KIRO_API_KEY]: "", ...env }), env)
  }
  envs.delete(JSON.stringify({ [KIRO_API_KEY]: "", ...probed }))
  return [...envs.values()]
}

type ActiveAccount = { type: "login" | "key"; id: string | undefined }

// undefined without a connection and for one that cannot be classified
async function activeAccount(context: Plugin.Context): Promise<ActiveAccount | undefined> {
  const connection = await context.integration.connection.active(KIRO_ID)
  if (!connection) return undefined
  const account = await connectedAccount(context, connection).catch(() => undefined)
  return account && { type: account.type, id: (connection as { id?: string }).id }
}

// every stored login, starting with the active one; what cannot be classified is left out
async function storedLogins(context: Plugin.Context, active: string | undefined): Promise<string[] | undefined> {
  if (active === undefined) return undefined
  const ids = new Set([active])
  try {
    const { data } = await context.integration.list()
    for (const connection of data.find(({ id }) => id === KIRO_ID)?.connections ?? []) {
      if (connection.type !== "credential") continue
      const account = await connectedAccount(context, connection).catch(() => undefined)
      if (account?.type === "login") ids.add(connection.id)
    }
  } catch {
    // the active login is known without the list
  }
  return [...ids]
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// build the detector over `state`. Timers are plain Node timers so tests can
// drive them with fake timers; `deps.probe` is injectable for the same reason.
export function createLogoutDetector(state: LogoutState, deps: LogoutDetectorDeps): LogoutDetector {
  const { context, probe = defaultProbe } = deps

  function bump(): void {
    state.generation += 1
  }

  function cancelFollowUp(): void {
    if (state.followUpTimer !== undefined) {
      clearTimeout(state.followUpTimer)
      state.followUpTimer = undefined
    }
    state.followUpPending = false
    state.followUpRetriesLeft = 0
  }

  // request one reload for a transition; a failing reload is reported, not
  // thrown, so the calling probe task settles normally
  async function reload(): Promise<void> {
    try {
      await deps.reload()
    } catch (error) {
      console.error(`${LOG_PREFIX} integration reload after a logout state change failed: ${describeError(error)}`)
    }
  }

  function scheduleFollowUp(): void {
    state.followUpPending = true
    const timer = setTimeout(() => {
      // a cancelled or replaced timer must not start a probe
      if (state.followUpTimer !== timer) return
      state.followUpTimer = undefined
      void run("follow-up")
    }, LOGOUT_FOLLOW_UP_MS)
    state.followUpTimer = timer
  }

  // apply one probe result. Returns the reload promise when a transition
  // happened so the caller can await it; undefined otherwise.
  function apply(status: LoginStatus | undefined, source: "step" | "follow-up"): Promise<void> | undefined {
    if (status === undefined) {
      if (source === "follow-up") state.followUpPending = false
      return undefined
    }

    // kiro-cli missing or not starting is not a logout, even if the SDK calls it
    // inconclusive; the login flow reports that case
    if (!status.installed) {
      if (source === "follow-up") state.followUpPending = false
      return undefined
    }

    if (status.inconclusive === true) {
      if (source !== "follow-up") return undefined
      // the confirming sample gave no answer: try once more, then give up and
      // leave `suspected` in place for the TUI dialog or a later step probe
      if (state.followUpRetriesLeft > 0) {
        state.followUpRetriesLeft -= 1
        scheduleFollowUp()
      } else {
        state.followUpPending = false
      }
      return undefined
    }

    if (status.authenticated) {
      return applyAuthenticated()
    }

    // definitive negative: installed, kiro-cli answered, not authenticated
    switch (state.stage) {
      case "none":
        bump()
        state.stage = "suspected"
        state.credentialIDs = status.credentialIDs
        state.followUpRetriesLeft = LOGOUT_FOLLOW_UP_RETRIES
        scheduleFollowUp()
        return reload()
      case "suspected":
        bump()
        state.stage = "confirmed"
        state.credentialIDs = status.credentialIDs
        cancelFollowUp()
        return reload()
      case "confirmed":
        if (source === "follow-up") state.followUpPending = false
        return undefined
    }
  }

  function applyAuthenticated(): Promise<void> | undefined {
    state.memoUntil = Date.now() + LOGOUT_MEMO_MS
    return clear()
  }

  function clear(): Promise<void> | undefined {
    bump()
    cancelFollowUp()
    if (state.stage === "none") return undefined
    state.stage = "none"
    state.credentialIDs = undefined
    return reload()
  }

  // a key is never flagged, so it also drops the result of a running probe
  function clearForeign(account: ActiveAccount | undefined): Promise<void> | undefined {
    if (state.disposed || account === undefined) return undefined
    const { credentialIDs } = state
    const unnamed = credentialIDs !== undefined && !credentialIDs.includes(account.id as string)
    return account.type === "key" || unnamed ? clear() : undefined
  }

  // kiro-cli's answer for the connected login; undefined when no login is
  // connected or the connection changed during the probe
  async function check(gen: number): Promise<LoginStatus | undefined> {
    if (context === undefined) return probe()
    const login = await activeAccount(context)
    await clearForeign(login)
    if (login?.type !== "login") return undefined
    const env = await loginEnv(context)
    if (state.disposed || gen !== state.generation) return undefined
    let status = await probe(env)
    if (isLoggedOut(status)) {
      const others = await otherLoginEnvs(env)
      if (others === undefined) return { ...status, inconclusive: true }
      // the first one again at the end: a login can be made there while the others answer
      for (const other of others.length ? [...others, env] : []) {
        if (state.disposed) return undefined
        status = await probe(other)
        if (!isLoggedOut(status)) break
      }
    }
    const credentialIDs = status.authenticated ? undefined : await storedLogins(context, login.id)
    const now = await activeAccount(context)
    return now?.type === "login" && now.id === login.id ? { ...status, credentialIDs } : undefined
  }

  // one probe task: start the fresh probe, then act on the result only when
  // the state is still the one the probe was started against
  async function run(source: "step" | "follow-up"): Promise<void> {
    const gen = state.generation
    if (source === "step") state.stepInflight = true
    try {
      const status = await check(gen)
      if (state.disposed || gen !== state.generation) return
      await apply(status, source)
    } catch (error) {
      if (state.disposed) return
      console.error(`${LOG_PREFIX} logout probe failed: ${describeError(error)}`)
      if (source === "follow-up" && gen === state.generation) state.followUpPending = false
    } finally {
      if (source === "step") state.stepInflight = false
    }
  }

  return {
    step(): void {
      if (state.disposed) return
      if (state.stepInflight || state.followUpPending) return
      // the memo is written by authenticated results only, so a flagged or
      // given-up location probes on every step
      if (Date.now() < state.memoUntil) return
      void run("step")
    },
    noteAuthenticated(): void {
      if (state.disposed) return
      void applyAuthenticated()
    },
    noteConnection(): void {
      if (state.disposed || context === undefined) return
      // nothing to drop: no flag and no check that could still raise one
      if (state.stage === "none" && !state.stepInflight) return
      void activeAccount(context).then(clearForeign).catch((error: unknown) => {
        console.error(`${LOG_PREFIX} connection check after a credential change failed: ${describeError(error)}`)
      })
    },
    dispose(): void {
      state.disposed = true
      bump()
      cancelFollowUp()
    },
  }
}

// both host generations, as in discovery.ts; an empty payload may be Kiro's
function isKiroCredentialEvent(event: HostEvent): boolean {
  const { type, data } = event as { type: string; data?: { integrationID?: unknown } }
  if (!["credential.updated", "credential.switched", "integration.connection.updated"].includes(type)) return false
  return data?.integrationID === undefined || data.integrationID === KIRO_ID
}

// register the `context` session hook driving the detector, scoped to
// `providerID` (the caller passes the kiro provider id; this module does not
// import auth.ts or discovery.ts, so auth.ts can import it without a cycle),
// and the listener for credential events. Returns one disposer that stops the
// detector and unregisters both.
export async function registerLogoutDetector(
  context: Plugin.Context,
  detector: LogoutDetector,
  providerID: string,
): Promise<() => Promise<void>> {
  // providerID scoping per installed d.ts ModelHookOptions
  // (dist/promise/registration.d.ts): the hook only fires for kiro steps
  const registration = await context.session.hook(
    "context",
    () => {
      // detect-and-signal only: nothing on the step path is awaited or thrown
      detector.step()
    },
    { providerID },
  )
  const readEnv = () => readProjectEnv(context)
  openProjects.add(readEnv)
  // Credential events may have been missed while disconnected.
  const stopEvents = listenToHostEvents(context, "logout", (event, renewed) => {
    if (renewed || isKiroCredentialEvent(event)) detector.noteConnection()
  })

  return async () => {
    openProjects.delete(readEnv)
    detector.dispose()
    await stopEvents() // never rejects
    await registration.dispose()
  }
}
