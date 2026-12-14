import type { Plugin } from "@opencode/plugin"
import { STARTUP_RPC } from "../startup-rpc.js"

/** Cache waiting state for read-only RPC; disposal is checked before state changes and deferred emits, disabling all later notices. */
export function createStartupReporter(context: Plugin.Context) {
  let waiting = false
  let disposed = false
  let emit: ((waiting: boolean) => Promise<void>) | undefined
  return {
    dispose() { disposed = true; emit = undefined },
    async register(): Promise<() => Promise<void>> {
      if (typeof context.rpc?.register !== "function") return async () => {}
      try {
        const registration = await context.rpc.register(STARTUP_RPC, { status: async () => ({ waiting }) })
        if (!disposed) emit = (waiting) => registration.events.emit("changed", { waiting })
        return async () => { emit = undefined; await registration.dispose() }
      } catch { return async () => {} }
    },
    report(next: boolean) {
      if (disposed || waiting === next) return
      waiting = next
      if (waiting) console.error("[opencode-kiro] Kiro is starting…")
      void Promise.resolve().then(() => { if (!disposed) return emit?.(next) }).catch(() => {})
    },
  }
}
