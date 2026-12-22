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
export const ACCOUNT_CHANGED = "Kiro account changed during startup; retry this message."
export const STARTUP_CHECK_FAILED = "Kiro startup check failed; this message was not sent:"
export const MODEL_UNAVAILABLE = "is not available for the connected account after discovery."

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
type Account = { key: string | undefined }
type Waiter = { account: Account | undefined; resume(): Promise<void>; reject(error: unknown): void }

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
  const notify = (waiting: boolean) => { try { notice(waiting) } catch {} }
  const quiet = () => {
    if (waiters.size) return
    clearTimeout(noticeTimer)
    noticeTimer = undefined
    if (visible) { visible = false; notify(false) }
  }

  // One check serves all requests of an account released together, which keeps their order.
  const checks = new Map<string | undefined, Promise<{ error: unknown } | undefined>>()
  const verify = (key: string | undefined) => {
    const running = checks.get(key)
    if (running) return running
    const check = Promise.resolve(source()?.verifyAccount(key)).then(() => undefined, (error: unknown) => ({ error }))
      .finally(() => { checks.delete(key) })
    checks.set(key, check)
    return check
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

  function run<T>(
    id: string, ownEnv: boolean, signal: AbortSignal | undefined, action: () => PromiseLike<T>,
  ): Promise<T> {
    const deadline = performance.now() + WAIT_MS
    return new Promise<T>((resolve, reject) => {
      let settled = false
      let waited = waiters.size > 0
      let checking = false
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
        async resume() {
          if (settled) return
          const expired = performance.now() >= deadline
          try {
            if (!admits(id, ownEnv, expired) || checking) return
            if (waited) {
              const own = waiter.account
              if (!own && expired) throw timeout()
              if (!own) return
              checking = true
              if (expired) {
                clearTimeout(timer)
                timer = setTimeout(() => fail(timeout()), CHECK_MS)
              }
              const refusal = await verify(own.key)
              checking = false
              if (settled) return
              // The current account is outdated for everyone; an older one only for its own requests.
              if (refusal && !recovering && own.key === account?.key) return update({ kind: "failed", error: refusal.error })
              if (refusal) return fail(refusal.error)
              if (!admits(id, ownEnv, expired)) return
            }
          } catch (error) { return fail(error) }
          settled = true
          cleanup()
          try { Promise.resolve(action()).then(resolve, reject) } catch (error) { reject(error) }
        },
      }
      if (signal?.aborted) return abort()
      const current = source()
      if (current && !disposed && state.kind === "failed" && !(state.missingCli && ownEnv)) {
        // Claimed before the first await, so requests arriving meanwhile join instead of starting another.
        state = { kind: "pending" }
        waiter.account = undefined
        recovering = true
        void current.recover().catch((error) => { if (recovering) update({ kind: "failed", error }) })
      }
      waiters.add(waiter)
      signal?.addEventListener("abort", abort, { once: true })
      void waiter.resume()
      waited = true
      if (!settled) {
        const expire = () => {
          const remaining = deadline - performance.now()
          if (remaining > 0) timer = setTimeout(expire, remaining)
          else if (checking) fail(timeout())
          else void waiter.resume()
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
    for (const waiter of [...waiters]) {
      waiter.account ??= account
      if (waiter.account.key !== undefined && waiter.account.key !== key) waiter.reject(new Error(ACCOUNT_CHANGED))
      else void waiter.resume()
    }
  }

  function update(next: StartupUpdate) {
    if (disposed) return
    if (next.kind === "account") return confirm(next.key)
    if (next.kind === "failed") recovering = false
    if (next.kind === "pending" && next.nonFinalFailure) nonFinalAnswer = true
    if (next.kind === "failed" || (next.kind === "ready" && next.models !== undefined)) nonFinalAnswer = false
    state = next
    for (const waiter of [...waiters]) void waiter.resume()
  }

  return {
    update,
    dispose() {
      disposed = true
      nonFinalAnswer = false
      for (const waiter of [...waiters]) waiter.reject(cancelled())
      quiet()
    },
    wrap<T>(model: T, id: string, ownEnv = false): T {
      if (typeof model !== "object" || model === null) return model
      if (!["doStream", "doGenerate"].some((key) => typeof Reflect.get(model, key) === "function")) return model
      return new Proxy(model, {
        get(target, key, receiver) {
          const method = Reflect.get(target, key, receiver)
          if (typeof method !== "function") return method
          if (key === "doGenerate") return (options: Parameters<Language["doGenerate"]>[0]) =>
            run(id, ownEnv, options.abortSignal, () => {
              turns.requestSent(options.headers)
              return Reflect.apply(method, target, [options])
            })
          if (key !== "doStream") return method
          return async (options: Parameters<Language["doStream"]>[0]) => {
            const abort = new AbortController()
            const forward = () => turns.cancel(() => abort.abort(options.abortSignal?.reason ?? cancelled()))
            const cleanup = () => options.abortSignal?.removeEventListener("abort", forward)
            let reader: ReadableStreamDefaultReader | undefined
            let acquiring: Promise<void> | undefined
            // Zero prefetch defers admission to first pull; cancellation aborts only this request.
            const stream = new ReadableStream({
              async pull(controller) {
                try {
                  if (!acquiring) {
                    abort.signal.addEventListener("abort", () => {
                      if (!options.abortSignal?.aborted) return
                      // The model may never settle its own read after an abort.
                      controller.error(abort.signal.reason)
                      void reader?.cancel(abort.signal.reason).catch(() => {})
                    }, { once: true })
                    options.abortSignal?.addEventListener("abort", forward, { once: true })
                    if (options.abortSignal?.aborted) forward()
                    acquiring = run<
                      Awaited<ReturnType<Language["doStream"]>>
                    >(id, ownEnv, abort.signal, () => {
                      turns.requestSent(options.headers)
                      return Reflect.apply(method, target, [{ ...options, abortSignal: abort.signal }])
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
