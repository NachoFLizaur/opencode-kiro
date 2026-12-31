import type { KiroACPProvider } from "kiro-acp-ai-provider"
import type { AisdkResources } from "./aisdk.js"

type DeletingProvider = KiroACPProvider & {
  deleteConversation(options: { sessionId: string }): Promise<boolean>
}

function canDelete(sdk: KiroACPProvider): sdk is DeletingProvider {
  return typeof (sdk as { deleteConversation?: unknown }).deleteConversation === "function"
}

/** Delete the Kiro sessions of chats deleted in OpenCode, in the background. Any provider records the deletion for
 * every directory, so without one in use a fresh one does; no kiro-cli is started for it. */
export function createChatDeletion(resources: AisdkResources): (sessionID: string) => void {
  const usable = (sdk: KiroACPProvider) => !resources.closed && !resources.replaced?.(sdk)
  const failed = (error: unknown) => console.error("[opencode-kiro] deleting the Kiro sessions of a chat failed", error)

  async function remove(sessionId: string) {
    const inUse = [...resources.ownedSdks].filter(usable)
    let kept = false
    for (const sdk of inUse.length ? inUse : [(await import("kiro-acp-ai-provider")).createKiroAcp()]) {
      // Another account or cleanup may have come in the meantime.
      if (!usable(sdk) || !canDelete(sdk)) continue
      try { if (await sdk.deleteConversation({ sessionId }) === false) kept = true } catch (error) { failed(error) }
    }
    if (kept) console.error(`[opencode-kiro] the Kiro sessions of chat ${sessionId} could not be deleted or noted for later and may stay in ~/.kiro/sessions`)
  }

  return (sessionID) => { void remove(sessionID).catch(failed) }
}
