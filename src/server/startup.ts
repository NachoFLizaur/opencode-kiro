import type { KiroACPProvider } from "kiro-acp-ai-provider"
import { createHostTurns, type HostTurns } from "./tool-cancellation.js"

export type StartupState =
  { kind: "pending"; nonFinalFailure?: boolean } |
  { kind: "ready"; models?: readonly { modelId: string }[] } |
  { kind: "failed"; error: unknown; missingCli?: boolean }
/** Discovery also names the account each of its connection reads found; hosts without ids have no key. */
export type StartupUpdate = StartupState | { kind: "account"; key: string | undefined }

/** Refusal texts shared with the retry guard, which must recognize every one of them. */
export const STARTUP_TIMEOUT = "Kiro did not become ready within 60 seconds; this message was not sent."
export const STARTUP_CANCELLED = "Kiro startup was cancelled"
export const ACCOUNT_CHANGED =
  "The Kiro connection selected in OpenCode changed during startup; send this message again."
export const STILL_ANSWERING = "Kiro is still answering another message on the account used before. " +
  "Wait for it or interrupt it, then send this message again."
export const STARTUP_CHECK_FAILED = "Kiro startup check failed; this message was not sent:"
export const MODEL_UNAVAILABLE = "is not available for the connected account after discovery."
export const STORED_LOGIN = "This message was not sent: kiro-cli would use its stored login instead of the connected API key. " +
  'Run "kiro-cli logout" to use the key, or connect "Kiro CLI Login" in OpenCode to use the login.'
/** The same where the plugin keeps the two apart, so a logout is not the answer. */
export const SEPARATE_LOGIN = "This message was not sent: kiro-cli would use a stored login instead of the connected API key, " +
  'although it was started apart from that login. Please report this, or connect "Kiro CLI Login" in OpenCode to use the login.'
export const PRIVATE_DIRECTORY = "This message was not sent: the private directory for Kiro API keys cannot be used:"
export const KEY_REJECTED = "Kiro did not accept the API key. It may be wrong, expired or revoked, " +
  "or your plan or administrator does not allow it. " +
  "Check it at https://app.kiro.dev, then connect Kiro again, or correct KIRO_API_KEY and restart OpenCode."
/** Not a refusal: the host may send the message again. */
export const NO_MODEL_LIST = "Kiro sent no model list. It may be slow or unreachable. " +
  "If this stays, check your API key at https://app.kiro.dev."
export const ACCOUNT_REFUSED = "Kiro refused the account of this API key:"

const WAIT_MS = 60_000
const CHECK_MS = 5_000
const timeout = () => new Error(`${STARTUP_TIMEOUT} Check Kiro sign-in and engine availability, then retry.`)
export const cancelled = () => new DOMException(STARTUP_CANCELLED, "AbortError")
export const modelUnavailable = (id: string) => new Error(`Kiro model "${id}" ${MODEL_UNAVAILABLE}`)
type Language = ReturnType<KiroACPProvider["languageModel"]>
/** What the queue asks of discovery. */
export interface StartupSource {
  /** Starts one discovery for a request that arrived after a final failure; rejects if its account is unreadable. */
  recover(): Promise<void>
  /** Rejects when this account is no longer the active one. */
  verifyAccount(key: string | undefined): Promise<void>
}
/** A provider's own say in a request, asked right before it is sent. */
export interface RequestGate {
  /** Throws or rejects its refusal; a promise only when the request has to wait. */
  enter(request: object, signal: AbortSignal): Promise<void> | void
  /** The request's answer has ended; repeated calls and unknown requests are ignored. */
  leave(request: object): void
}
type Account = { key: string | undefined }
type Waiter = { account: Account | undefined; resume(verified?: boolean): void; reject(error: unknown): void }

/** Holds requests until discovery answers. A final failure refuses all of them, and the next request
 * starts discovery again. At the deadline a request is sent only if discovery had failed temporarily. */
export function createStartupQueue(
  notice: (waiting: boolean) => void = () => {},
  turns: HostTurns = createHostTurns(),
  source: () => StartupSource | undefined = () => undefined,
) {
  let state: StartupState = { kind: "pending" }
  let account: Account | undefined
  let recovering = false
  let nonFinalAnswer = false
  let disposed = false
  let visible = false
  let noticeTimer: ReturnType<typeof setTimeout> | undefined
  const waiters = new Set<Waiter>()
  // Requests the SDK may still be working on; cleanup aborts them so none outlives its provider.
  // Until its first part arrives a request also has its origin, so an interrupt can stop it.
  const active = new Map<AbortController, { sessionID?: string; since: number } | undefined>()
  const begin = (abort: AbortController, headers: Record<string, string | undefined> | undefined) => {
    active.set(abort, { sessionID: headers?.["x-opencode-session-id"], since: Date.now() })
  }
  const notify = (waiting: boolean) => { try { notice(waiting) } catch {} }
  const quiet = () => {
    if (waiters.size) return
    checks.clear()
    clearTimeout(noticeTimer)
    noticeTimer = undefined
    if (visible) { visible = false; notify(false) }
  }

  // One check serves all waiting requests of an account, in order. Removing it here drops its result.
  const checks = new Map<string | undefined, object>()
  const verify = (key: string | undefined) => {
    if (checks.has(key)) return
    const check = {}
    checks.set(key, check)
    const settle = (refusal?: { error: unknown }) => {
      if (checks.get(key) !== check) return
      checks.delete(key)
      // The current account is outdated for everyone; an older one only for its own requests.
      if (refusal && !recovering && key === account?.key) return update({ kind: "failed", error: refusal.error })
      for (const waiter of [...waiters]) {
        if (!waiter.account || waiter.account.key !== key) continue
        if (refusal) waiter.reject(refusal.error)
        else waiter.resume(true)
      }
    }
    void Promise.resolve(source()?.verifyAccount(key)).then(() => settle(), (error: unknown) => settle({ error }))
  }

  // A check that outlived a request may be stuck: the others get a fresh one.
  const recheck = (key: string | undefined) => {
    if (checks.delete(key)) for (const waiter of [...waiters]) waiter.resume()
  }

  /** True when a request may be sent, false while it must wait; throws its refusal. */
  const admits = (id: string, ownEnv: boolean, expired: boolean): boolean => {
    if (disposed) throw cancelled()
    if (state.kind === "failed") {
      // Discovery only searched the host's PATH; the SDK searches the provider's own environment.
      if (state.missingCli && ownEnv) return true
      throw state.error
    }
    const models = state.kind === "ready" ? state.models : undefined
    if (expired && (!nonFinalAnswer || models)) throw timeout()
    if (state.kind === "pending" && !expired) return false
    if (models && !models.some((model) => model.modelId === id)) throw modelUnavailable(id)
    return true
  }

  // Claimed before the first await, so requests arriving meanwhile join instead of starting another.
  const recover = () => {
    const current = source()
    if (disposed || !current) return
    state = { kind: "pending" }
    recovering = true
    void current.recover().catch((error) => { if (recovering) update({ kind: "failed", error }) })
  }

  function run<T>(
    id: string, ownEnv: boolean, signal: AbortSignal | undefined, action: () => PromiseLike<T>,
  ): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason ?? cancelled())
    if (state.kind === "failed" && !(state.missingCli && ownEnv)) recover()
    const deadline = performance.now() + WAIT_MS
    return new Promise<T>((resolve, reject) => {
      let settled = false
      let waited = waiters.size > 0
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", abort)
        waiters.delete(waiter)
        quiet()
      }
      const fail = (error: unknown) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
      const abort = () => fail(signal?.reason ?? cancelled())
      const waiter: Waiter = {
        account: recovering ? undefined : account,
        reject: fail,
        resume(verified = false) {
          if (settled) return
          try {
            if (!admits(id, ownEnv, performance.now() >= deadline)) return
          } catch (error) { return fail(error) }
          if (waited && !verified) {
            if (waiter.account) verify(waiter.account.key)
            return
          }
          settled = true
          cleanup()
          try { Promise.resolve(action()).then(resolve, reject) } catch (error) { reject(error) }
        },
      }
      waiters.add(waiter)
      signal?.addEventListener("abort", abort, { once: true })
      waiter.resume()
      waited = true
      if (!settled) {
        const expire = () => {
          const remaining = deadline - performance.now()
          if (remaining > 0) { timer = setTimeout(expire, remaining); return }
          // Without an account the connection read itself is stuck; the next request starts another.
          if (!waiter.account) return update({ kind: "failed", error: timeout() })
          const { key } = waiter.account
          timer = setTimeout(() => { fail(timeout()); recheck(key) }, CHECK_MS)
          waiter.resume()
          if (settled) recheck(key)
        }
        timer = setTimeout(expire, WAIT_MS)
        if (!visible && noticeTimer === undefined) {
          noticeTimer = setTimeout(() => {
            noticeTimer = undefined
            if (!disposed && waiters.size && state.kind === "pending") {
              visible = true
              notify(true)
            }
          }, 1_000)
        }
      }
    })
  }

  // The only place that binds waiting requests: once, to the first account confirmed after they joined.
  function confirm(key: string | undefined) {
    if (account?.key !== undefined && account.key !== key) {
      state = { kind: "pending" }
      nonFinalAnswer = false
    }
    account = { key }
    recovering = false
    checks.clear()
    for (const waiter of [...waiters]) {
      waiter.account ??= account
      if (waiter.account.key !== undefined && waiter.account.key !== key) waiter.reject(new Error(ACCOUNT_CHANGED))
      else waiter.resume()
    }
  }

  function update(next: StartupUpdate) {
    if (disposed) return
    if (next.kind === "account") return confirm(next.key)
    if (next.kind === "failed") recovering = false
    if (next.kind === "pending" && next.nonFinalFailure) nonFinalAnswer = true
    if (next.kind === "failed" || (next.kind === "ready" && next.models !== undefined)) nonFinalAnswer = false
    state = next
    for (const waiter of [...waiters]) waiter.resume()
  }

  return {
    update,
    /** Starts discovery again; requests from now on wait for the account it finds. */
    recover,
    /** Stop a session's requests from before `created` that have no reply yet, waiting here or on a starting Kiro. */
    interrupt(sessionID: string, created?: number) {
      for (const [request, origin] of [...active]) {
        if (origin?.sessionID !== sessionID || origin.since > (created || Infinity)) continue
        turns.cancel(() => request.abort(cancelled()))
      }
    },
    dispose() {
      disposed = true
      nonFinalAnswer = false
      for (const waiter of [...waiters]) waiter.reject(cancelled())
      for (const request of [...active.keys()]) turns.cancel(() => request.abort(cancelled()))
      quiet()
    },
    wrap<T>(model: T, id: string, ownEnv = false, gate?: RequestGate): T {
      if (typeof model !== "object" || model === null) return model
      if (!["doStream", "doGenerate"].some((key) => typeof Reflect.get(model, key) === "function")) return model
      const send = <R>(request: AbortController, signal: AbortSignal, action: () => R) => {
        const waiting = gate?.enter(request, signal)
        return waiting ? waiting.then(action) : action()
      }
      const end = (request: AbortController) => {
        active.delete(request)
        gate?.leave(request)
      }
      return new Proxy(model, {
        get(target, key, receiver) {
          const method = Reflect.get(target, key, receiver)
          if (typeof method !== "function") return method
          if (key === "doGenerate") return (options: Parameters<Language["doGenerate"]>[0]) => {
            const abort = new AbortController()
            const abortSignal = AbortSignal.any([abort.signal, ...(options.abortSignal ? [options.abortSignal] : [])])
            begin(abort, options.headers)
            return run(id, ownEnv, abortSignal, () => {
              turns.requestSent(options)
              return send(abort, abortSignal, () => Reflect.apply(method, target, [{ ...options, abortSignal }]))
            }).finally(() => end(abort))
          }
          if (key !== "doStream") return method
          return async (options: Parameters<Language["doStream"]>[0]) => {
            const abort = new AbortController()
            const forward = () => turns.cancel(() => abort.abort(options.abortSignal?.reason ?? cancelled()))
            const cleanup = () => {
              end(abort)
              options.abortSignal?.removeEventListener("abort", forward)
            }
            let reader: ReadableStreamDefaultReader | undefined
            let acquiring: Promise<void> | undefined
            let closed = false
            // Zero prefetch defers admission to first pull; cancellation aborts only this request.
            const stream = new ReadableStream({
              async pull(controller) {
                try {
                  if (!acquiring) {
                    begin(abort, options.headers)
                    abort.signal.addEventListener("abort", () => {
                      end(abort)
                      if (closed) return
                      // The model may never settle its own read after an abort.
                      controller.error(abort.signal.reason)
                      void reader?.cancel(abort.signal.reason).catch(() => {})
                    }, { once: true })
                    options.abortSignal?.addEventListener("abort", forward, { once: true })
                    if (options.abortSignal?.aborted) forward()
                    acquiring = run<
                      Awaited<ReturnType<Language["doStream"]>>
                    >(id, ownEnv, abort.signal, () => {
                      turns.requestSent(options)
                      return send(abort, abort.signal, () => Reflect.apply(method, target, [{ ...options, abortSignal: abort.signal }]))
                    })
                      .then(async (result) => {
                        if (abort.signal.aborted) { await turns.cancel(() => result.stream.cancel()); return }
                        reader = result.stream.getReader()
                      })
                  }
                  await acquiring
                  if (abort.signal.aborted) return
                  const item = await reader!.read()
                  if (abort.signal.aborted) return
                  if (active.has(abort)) active.set(abort, undefined)
                  if (item.done) { cleanup(); reader!.releaseLock(); controller.close() }
                  else controller.enqueue(item.value)
                } catch (error) {
                  cleanup()
                  if (reader) {
                    try { await reader.cancel(error) } catch {}
                    try { reader.releaseLock() } catch {}
                  }
                  controller.error(error)
                }
              },
              async cancel() {
                closed = true
                turns.cancel(() => abort.abort(cancelled()))
                cleanup()
                if (reader) { try { await turns.cancel(() => reader!.cancel()) } finally { reader.releaseLock() } }
              },
            }, { highWaterMark: 0 })
            return { stream }
          }
        },
      })
    },
  }
}
