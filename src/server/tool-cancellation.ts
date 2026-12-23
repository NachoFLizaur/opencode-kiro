import type { Plugin } from "@opencode/plugin"
import type { AisdkResources } from "./aisdk.js"

/** Match SDK-owned cancellation ids against live host calls before interrupting their session.
 * Early ids deny dispatch while retained (newest 1024); missing host APIs log instead. Cleanup disables forwarding. */
export async function registerToolCancellation(context: Plugin.Context, resources: AisdkResources): Promise<() => Promise<void>> {
  const running = new Map<string, string>()
  const cancelled = new Set<string>()
  const interrupting = new Set<string>()
  const canObserve = typeof context.tool?.hook === "function"
  let disposed = false
  resources.toolCancelled = (callId) => {
    if (disposed) return
    if (!canObserve) {
      console.error(`[opencode-kiro] Kiro cancelled tool ${callId}; host tool hooks unavailable, cannot stop host work`)
      return
    }
    const sessionID = running.get(callId)
    if (!sessionID || typeof context.session.interrupt !== "function") {
      cancelled.add(callId)
      if (cancelled.size > 1024) cancelled.delete(cancelled.values().next().value!)
      console.error(`[opencode-kiro] Kiro cancelled tool ${callId}; ${sessionID ? "host interrupt API unavailable" : "no running host call; dispatch will be refused if it arrives"}`)
      return
    }
    running.delete(callId)
    if (interrupting.has(sessionID)) return
    interrupting.add(sessionID)
    console.error(`[opencode-kiro] Kiro cancelled tool ${callId}; interrupting session ${sessionID}`)
    void Promise.resolve().then(() => { if (!disposed) return context.session.interrupt({ sessionID }) }).catch((error: unknown) => {
      console.error("[opencode-kiro] host tool cancellation failed", error)
    }).finally(() => { interrupting.delete(sessionID) })
  }
  const registrations: Array<{ dispose(): Promise<void> }> = []
  try {
    if (canObserve) {
      registrations.push(await context.tool.hook("execute.before", async (event) => {
        if (disposed) return
        if (cancelled.delete(event.id)) throw new Error("Kiro cancelled this tool call before execution")
        running.set(event.id, event.sessionID)
      }))
      registrations.push(await context.tool.hook("execute.after", async (event) => {
        running.delete(event.id)
      }))
    }
  } catch (error) {
    resources.toolCancelled = undefined
    for (const registration of registrations) await registration.dispose().catch(() => {})
    throw error
  }
  return async () => {
    disposed = true
    resources.toolCancelled = undefined
    running.clear()
    cancelled.clear()
    interrupting.clear()
    const results = await Promise.allSettled(registrations.map((registration) => registration.dispose()))
    const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : [])
    if (errors.length) throw new AggregateError(errors, "Kiro tool cancellation cleanup failed")
  }
}
