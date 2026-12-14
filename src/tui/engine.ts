import type { LogoutLocation } from "./logout.js"
import { ENGINE_RPC } from "../engine-rpc.js"

interface EngineContext {
  readonly location?: LogoutLocation
  readonly data?: { readonly location?: { default?(): LogoutLocation } }
  readonly client?: { rpc?: (definition: typeof ENGINE_RPC) => {
    status(input: object, options: { location?: LogoutLocation; signal: AbortSignal }): Promise<unknown>
    events: { on(name: "changed", handler: (event: { data: unknown; location?: LogoutLocation }) => void, options: { signal: AbortSignal }): () => void }
  } }
  readonly ui: { readonly toast?: { show(options: { title: string; message: string; variant: "info" | "warning"; duration: number }): void } }
}

/** Accept only ready SDK status; malformed or old-SDK data never becomes an active-engine notice. */
export function engineNotice(value: unknown): { message: string; variant: "info" | "warning" } | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const status = value as Record<string, unknown>
  if (status.ready !== true || (status.engine !== "v2" && status.engine !== "v3") ||
    (status.selection !== "explicit" && status.selection !== "default")) return undefined
  const fallback = typeof status.fallbackReason === "string" && status.fallbackReason ? status.fallbackReason : undefined
  return { message: `Engine ${status.engine} (${status.selection})${fallback ? `; fallback: ${fallback}` : ""}`,
    variant: fallback ? "warning" : "info" }
}

/** Subscribe before reading status; notices never refresh routing, and abort/disposal suppress late responses. */
export function createEngineWatcher(context: EngineContext) {
  let disposed = false
  let previous: string | undefined
  let version = 0
  const abort = new AbortController()
  let unsubscribe: (() => void) | undefined
  const show = (status: unknown): void => {
    if (disposed) return
    const notice = engineNotice(status)
    if (!notice || previous === notice.message) return
    previous = notice.message
    context.ui.toast?.show({ title: "Kiro", ...notice, duration: notice.variant === "warning" ? 10_000 : 5_000 })
  }
  if (typeof context.client?.rpc === "function" && typeof context.ui.toast?.show === "function") {
    try {
      const location = context.location ?? context.data?.location?.default?.()
      const rpc = context.client.rpc(ENGINE_RPC)
      unsubscribe = rpc.events.on("changed", (event) => {
        if (!location || !event.location || event.location.directory !== location.directory ||
          event.location.workspaceID !== location.workspaceID) return
        version++
        show(event.data)
      }, { signal: abort.signal })
      const queriedVersion = version
      void rpc.status({}, { location, signal: abort.signal }).then((status) => {
        if (version === queriedVersion) show(status)
      }).catch(() => {})
    } catch {}
  }
  return { dispose: () => { disposed = true; abort.abort(); unsubscribe?.() } }
}
