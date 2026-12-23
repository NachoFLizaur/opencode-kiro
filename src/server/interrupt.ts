import type { Plugin } from "@opencode/plugin"
import type { KiroACPProvider } from "kiro-acp-ai-provider"
import type { AisdkResources } from "./aisdk.js"

type CancellableProvider = KiroACPProvider & {
  cancelTurn(options: { sessionId: string }): unknown
}

function canCancelTurn(sdk: KiroACPProvider): sdk is CancellableProvider {
  return typeof (sdk as { cancelTurn?: unknown }).cancelTurn === "function"
}

/** Reject non-user events before inspecting SDKs; missing cancelTurn disables forwarding.
 * Forward only the event's session ID; cleanup aborts, closes and awaits the consumer.
 */
export function registerInterruptCancellation(
  context: Plugin.Context,
  resources: AisdkResources,
): () => Promise<void> {
  const abort = new AbortController()
  const iterator = context.event.subscribe({ signal: abort.signal })[Symbol.asyncIterator]()
  const task = (async () => {
    while (!abort.signal.aborted) {
      const result = await iterator.next()
      if (result.done || abort.signal.aborted) return
      const event = result.value
      if (event.type !== "session.execution.interrupted" || event.data.reason !== "user") continue
      for (const sdk of resources.ownedSdks) {
        try {
          if (canCancelTurn(sdk)) sdk.cancelTurn({ sessionId: event.data.sessionID })
        } catch (error) {
          console.error("[opencode-kiro] turn cancellation failed", error)
        }
      }
    }
  })().catch((error: unknown) => {
    if (!abort.signal.aborted) console.error("[opencode-kiro] interrupt subscription failed", error)
  })

  return async () => {
    abort.abort()
    try {
      await iterator.return?.()
    } catch {}
    await task
  }
}
