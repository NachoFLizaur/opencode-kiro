import type { Plugin } from "@opencode/plugin"
import type { KiroACPProvider } from "kiro-acp-ai-provider"
import type { AisdkResources } from "./aisdk.js"
import { listenToHostEvents } from "./host-events.js"
import { createHostTurns, type HostTurns } from "./tool-cancellation.js"

type CancellableProvider = KiroACPProvider & {
  cancelTurn(options: { sessionId: string }): unknown
}

function canCancelTurn(sdk: KiroACPProvider): sdk is CancellableProvider {
  return typeof (sdk as { cancelTurn?: unknown }).cancelTurn === "function"
}

/** Release host tool calls as they end, forward user-interrupted session IDs to cancellable SDKs and report
 * deleted sessions until cleanup aborts, closes and awaits the listener. */
export function registerInterruptCancellation(
  context: Plugin.Context,
  resources: AisdkResources,
  turns: HostTurns = createHostTurns(),
  stopStarting: (sessionID: string, created?: number) => void = () => {},
  deleted: (sessionID: string) => void = () => {},
): () => Promise<void> {
  return listenToHostEvents(context, "interrupt", (event) => {
    if (event.type === "session.tool.success" || event.type === "session.tool.failed") turns.releaseCall(event.data.id)
    if (event.type === "session.deleted") deleted(event.data.sessionID)
    if (
      event.type !== "session.execution.succeeded" &&
      event.type !== "session.execution.failed" &&
      event.type !== "session.execution.interrupted"
    ) return
    const sessionID = event.data.sessionID
    const latest = turns.releaseSession(sessionID, event.created)
    if (event.type !== "session.execution.interrupted" || event.data.reason !== "user") return
    // The SDK cannot cancel these yet: they have no Kiro turn.
    stopStarting(sessionID, event.created)
    if (!latest) {
      console.error(`[opencode-kiro] late interrupt of session ${sessionID} ignored; a newer request was already sent`)
      return
    }
    turns.interrupted(sessionID)
    for (const sdk of resources.ownedSdks) {
      try {
        if (canCancelTurn(sdk)) turns.cancel(() => sdk.cancelTurn({ sessionId: sessionID }))
      } catch (error) {
        console.error("[opencode-kiro] turn cancellation failed", error)
      }
    }
  })
}
