import type { Plugin } from "@opencode/plugin"
import { STALL_RPC } from "../stall-rpc.js"
import { settleWithin, STOP_WAIT_MS } from "./deadline.js"

/** Stall event of SDKs with `onStall`; `sessionId` is OpenCode's session. */
export type StallEvent =
  | { id: string; sessionId?: string; state: "start" | "change"; notice: string; since: number }
  | { id: string; sessionId?: string; state: "end" }

const CONFIRM_WAIT_MS = 1_000

interface OpenStall {
  readonly directory: string
  readonly owner: object
  readonly stall: { id: string; sessionID: string; notice: string }
  readonly answer: (shown: boolean) => void
}

// After a configuration reload a running turn keeps its plugin instance while calls reach the new one, so all
// instances share the open stalls. A local plugin is imported again then, which rules out a module variable.
const shared = globalThis as { [key: symbol]: Map<string, OpenStall> | undefined }
const open = shared[Symbol.for("opencode-kiro.stalls")] ??= new Map<string, OpenStall>()

/** Offer open stalls to connected TUIs. A start is answered true once a TUI shows it, otherwise false. */
export function createStallReporter(context: Plugin.Context, directory: () => string | undefined) {
  const owner = {}
  let disposed = false
  let emit: (() => Promise<void>) | undefined
  let published: Promise<unknown> = Promise.resolve()
  const list = () => {
    const here = directory()
    return { stalls: [...open.values()].filter((entry) => entry.directory === here).map((entry) => entry.stall) }
  }
  const publish = () => {
    const send = emit
    published = published.then(() => send?.()).catch(() => {})
  }
  return {
    async register(): Promise<() => Promise<void>> {
      if (typeof context.rpc?.register !== "function") return async () => {}
      try {
        const registration = await context.rpc.register(STALL_RPC, {
          status: async () => list(),
          shown: async (input) => { open.get((input as { id: string }).id)?.answer(true); return {} },
        })
        if (!disposed) emit = () => registration.events.emit("changed", list())
        return async () => {
          await settleWithin(STOP_WAIT_MS, "stall notice", [published])
          await registration.dispose()
        }
      } catch { return async () => {} }
    },
    report(event: StallEvent): boolean | Promise<boolean> {
      if (event.state === "start") {
        const here = directory()
        if (!emit || !here || !event.sessionId) return false
        const stall = { id: event.id, sessionID: event.sessionId, notice: event.notice }
        return new Promise((resolve) => {
          const answer = (shown: boolean) => { clearTimeout(timer); resolve(shown) }
          const timer = setTimeout(answer, CONFIRM_WAIT_MS, false)
          timer.unref()
          open.set(event.id, { directory: here, owner, stall, answer })
          publish()
        })
      }
      const entry = open.get(event.id)
      if (!entry) return false
      if (event.state === "change") open.set(event.id, { ...entry, stall: { ...entry.stall, notice: event.notice } })
      else {
        open.delete(event.id)
        entry.answer(false)
      }
      publish()
      return false
    },
    dispose() {
      disposed = true
      const own = [...open.values()].filter((entry) => entry.owner === owner)
      for (const { stall, answer } of own) {
        open.delete(stall.id)
        answer(false)
      }
      if (own.length > 0) publish()
      emit = undefined
    },
  }
}
