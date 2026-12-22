import type { Plugin } from "@opencode/plugin"
import type { KiroACPProvider } from "kiro-acp-ai-provider"
import type { AisdkResources } from "./aisdk.js"
import { createHostTurns, type HostTurns } from "./tool-cancellation.js"

type CancellableProvider = KiroACPProvider & {
  cancelTurn(options: { sessionId: string }): unknown
}

function canCancelTurn(sdk: KiroACPProvider): sdk is CancellableProvider {
  return typeof (sdk as { cancelTurn?: unknown }).cancelTurn === "function"
}

/** Release host tool calls as they end and forward user-interrupted session IDs to cancellable SDKs
 * until cleanup aborts, closes and awaits the consumer. */
export function registerInterruptCancellation(
  context: Plugin.Context,
  resources: AisdkResources,
  turns: HostTurns = createHostTurns(),
): () => Promise<void> {
  const abort = new AbortController()
  const iterator = context.event.subscribe({ signal: abort.signal })[Symbol.asyncIterator]()
  const task = (async () => {
    while (!abort.signal.aborted) {
      const result = await iterator.next()
      if (result.done || abort.signal.aborted) return
      const event = result.value
      if (event.type === "session.tool.success" || event.type === "session.tool.failed") turns.releaseCall(event.data.id)
      if (
        event.type !== "session.execution.succeeded" &&
        event.type !== "session.execution.failed" &&
        event.type !== "session.execution.interrupted"
      ) continue
      const sessionID = event.data.sessionID
      const latest = turns.releaseSession(sessionID, event.created)
      if (event.type !== "session.execution.interrupted" || event.data.reason !== "user") continue
      if (!latest) {
        console.error(`[opencode-kiro] late interrupt of session ${sessionID} ignored; a newer request was already sent`)
        continue
      }
      for (const sdk of resources.ownedSdks) {
        try {
          if (canCancelTurn(sdk)) turns.cancel(() => sdk.cancelTurn({ sessionId: sessionID }))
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
