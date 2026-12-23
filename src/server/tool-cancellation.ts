import type { Plugin } from "@opencode/plugin"
import type { AisdkResources } from "./aisdk.js"

export type HostTurns = ReturnType<typeof createHostTurns>

/** Host-side turn activity shared by the interrupt listener, the request queue and tool cancellation. */
export function createHostTurns() {
  const running = new Map<string, { sessionID: string; since: number }>()
  const refused = new Set<string>()
  const requests = new Map<string, number>()
  const interrupts = new Map<string, number>()
  const wasInterrupted = (sessionID: string) => Date.now() - (interrupts.get(sessionID) ?? -Infinity) < 5_000
  let cancelling = false
  return {
    wasInterrupted,
    interrupted(sessionID: string) {
      for (const id of interrupts.keys()) if (!wasInterrupted(id)) interrupts.delete(id)
      interrupts.set(sessionID, Date.now())
    },
    running,
    refused,
    get cancelling() { return cancelling },
    /** Run a cancellation the host already decided; SDK callbacks fired meanwhile only echo it. */
    cancel<T>(action: () => T): T {
      const outer = cancelling
      cancelling = true
      try { return action() } finally { cancelling = outer }
    },
    releaseCall(callId: string) {
      running.delete(callId)
      refused.delete(callId)
    },
    /** Titles and other requests without tools run on a Kiro client that a turn's cancellation never touches. */
    requestSent({ headers, tools }: { headers?: Record<string, string | undefined>; tools?: readonly unknown[] }) {
      if (!tools?.length) return
      const sessionID = headers?.["x-opencode-session-id"]
      if (sessionID) requests.set(sessionID, Date.now())
    },
    /** Release what an execution ended at `created` left behind; false when a newer request was already sent. */
    releaseSession(sessionID: string, created?: number): boolean {
      // Hosts without event times report 0 or nothing; everything then counts as older.
      const end = created || Infinity
      for (const [callId, call] of running) {
        if (call.sessionID === sessionID && call.since <= end) running.delete(callId)
      }
      if ((requests.get(sessionID) ?? 0) > end) return false
      requests.delete(sessionID)
      return true
    },
  }
}

/** Match cancellation IDs to live calls or deny early dispatch (newest 1024);
 * missing host APIs log instead, and cleanup disables forwarding. */
export async function registerToolCancellation(
  context: Plugin.Context,
  resources: AisdkResources,
  turns: HostTurns = createHostTurns()
): Promise<() => Promise<void>> {
  const { running, refused } = turns
  const interrupting = new Set<string>()
  const canObserve = typeof context.tool?.hook === "function"
  let disposed = false
  resources.toolCancelled = (callId) => {
    if (disposed || turns.cancelling) return
    if (!canObserve) {
      console.error(`[opencode-kiro] Kiro cancelled tool ${callId}; host tool hooks unavailable, cannot stop host work`)
      return
    }
    const sessionID = running.get(callId)?.sessionID
    if (!sessionID || typeof context.session.interrupt !== "function") {
      refused.add(callId)
      if (refused.size > 1024) refused.delete(refused.values().next().value!)
      console.error(`[opencode-kiro] Kiro cancelled tool ${callId}; ${sessionID ? "host interrupt API unavailable" : "no running host call; dispatch will be refused if it arrives"}`)
      return
    }
    running.delete(callId)
    if (interrupting.has(sessionID)) return
    interrupting.add(sessionID)
    console.error(`[opencode-kiro] Kiro cancelled tool ${callId}; interrupting session ${sessionID}`)
    void Promise.resolve().then(() => {
      if (!disposed) return context.session.interrupt({ sessionID })
    }).catch((error: unknown) => {
      console.error("[opencode-kiro] host tool cancellation failed", error)
    }).finally(() => { interrupting.delete(sessionID) })
  }
  const registrations: Array<{ dispose(): Promise<void> }> = []
  try {
    if (canObserve) {
      registrations.push(await context.tool.hook("execute.before", async (event) => {
        if (disposed) return
        if (refused.delete(event.id)) throw new Error("Kiro cancelled this tool call before execution")
        running.set(event.id, { sessionID: event.sessionID, since: Date.now() })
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
    refused.clear()
    interrupting.clear()
    const results = await Promise.allSettled(registrations.map((registration) => registration.dispose()))
    const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : [])
    if (errors.length) throw new AggregateError(errors, "Kiro tool cancellation cleanup failed")
  }
}
