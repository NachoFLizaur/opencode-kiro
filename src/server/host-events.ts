import type { Plugin } from "@opencode/plugin"

export type HostEvent =
  ReturnType<Plugin.Context["event"]["subscribe"]> extends AsyncIterable<infer E> ? E : never

const RETRY_MIN_MS = 1_000
const RETRY_MAX_MS = 30_000

/** Handle host events in order and resubscribe after an error or end; `renewed` marks the first event after
 * such a gap. The returned cleanup never rejects. */
export function listenToHostEvents(
  context: Plugin.Context,
  label: string,
  handle: (event: HostEvent, renewed: boolean) => void,
): () => Promise<void> {
  const abort = new AbortController()
  let iterator: AsyncIterator<HostEvent> | undefined
  let stopWaiting = () => {}
  const close = async () => {
    const current = iterator
    iterator = undefined
    await current?.return?.()
  }

  const task = (async () => {
    let delay = RETRY_MIN_MS
    let renewed = false
    while (true) {
      let failure: unknown = "stream ended"
      try {
        iterator = context.event.subscribe({ signal: abort.signal })[Symbol.asyncIterator]()
        while (true) {
          const result = await iterator.next()
          if (abort.signal.aborted) return
          if (result.done) break
          handle(result.value, renewed)
          renewed = false
          delay = RETRY_MIN_MS
        }
      } catch (error) {
        failure = error
      }
      if (abort.signal.aborted) return
      if (!renewed) console.error(`[opencode-kiro] ${label} event stream lost; reconnecting`, failure)
      renewed = true
      void close().catch(() => {})
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delay)
        stopWaiting = () => { clearTimeout(timer); resolve() }
      })
      if (abort.signal.aborted) return
      delay = Math.min(delay * 2, RETRY_MAX_MS)
    }
  })()

  return async () => {
    abort.abort()
    stopWaiting()
    const [closed] = await Promise.allSettled([close(), task])
    if (closed.status === "rejected") {
      console.error(`[opencode-kiro] closing the ${label} event stream failed`, closed.reason)
    }
  }
}
