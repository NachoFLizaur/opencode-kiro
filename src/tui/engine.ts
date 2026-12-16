import type { LogoutLocation } from "./logout.js"
import { ENGINE_RPC } from "../engine-rpc.js"
import { STARTUP_RPC } from "../startup-rpc.js"

interface EngineContext {
  readonly location?: LogoutLocation
  readonly data?: { readonly location?: { default?(): LogoutLocation } }
  readonly client?: { rpc?: (definition: typeof ENGINE_RPC) => {
    status(input: object, options: { location?: LogoutLocation; signal: AbortSignal }): Promise<unknown>
    events: {
      on(
        name: "changed",
        handler: (event: { data: unknown; location?: LogoutLocation }) => void,
        options: { signal: AbortSignal }
      ): () => void
    }
  } }
  readonly ui: { readonly toast?: {
    show(options: { title: string; message: string; variant: "info" | "warning"; duration: number }): void
  } }
}

/** Only ready, validated SDK status becomes an engine notice. */
export function engineNotice(value: unknown): { message: string; variant: "info" | "warning" } | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const status = value as Record<string, unknown>
  if (status.ready !== true || (status.engine !== "v2" && status.engine !== "v3") ||
    (status.selection !== "explicit" && status.selection !== "default")) return undefined
  const fallback = typeof status.fallbackReason === "string" && status.fallbackReason ?
    status.fallbackReason : undefined
  return { message: `Engine ${status.engine} (${status.selection})${fallback ? `; fallback: ${fallback}` : ""}`,
    variant: fallback ? "warning" : "info" }
}

/** Subscribe before reading status, suppressing late responses after abort/disposal. */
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

interface StartupContext extends Omit<EngineContext, "client"> {
  readonly client?: { rpc?: (definition: typeof ENGINE_RPC | typeof STARTUP_RPC) => {
    status(input: object, options: { location?: LogoutLocation; signal: AbortSignal }): Promise<unknown>
    events: {
      on(
        name: "changed",
        handler: (event: { data: unknown; location?: LogoutLocation }) => void,
        options: { signal: AbortSignal }
      ): () => void
    }
  } }
}

/** Subscribe before querying, rejecting stale locations/revisions and post-disposal notices. */
export function createStartupWatcher(context: StartupContext) {
  let disposed = false
  let waiting = false
  let revision = 0
  const abort = new AbortController()
  let unsubscribe: (() => void) | undefined
  const location = context.location ?? context.data?.location?.default?.()
  const accept = (value: unknown) => {
    if (disposed || typeof value !== "object" || value === null ||
      typeof (value as { waiting?: unknown }).waiting !== "boolean") return
    const next = (value as { waiting: boolean }).waiting
    if (waiting === next) return
    waiting = next
    if (next) {
      context.ui.toast?.show({ title: "Kiro", message: "Kiro is starting…", variant: "info", duration: 3_000 })
    } else {
      const queried = revision
      void context.client?.rpc?.(ENGINE_RPC).status({}, { location, signal: abort.signal }).then((status) => {
        if (disposed || revision !== queried) return
        const notice = engineNotice(status)
        if (notice) context.ui.toast?.show({ title: "Kiro", ...notice, duration: notice.variant === "warning" ? 10_000 : 5_000 })
      }).catch(() => {})
    }
  }
  if (typeof context.client?.rpc === "function" && typeof context.ui.toast?.show === "function") {
    try {
      const rpc = context.client.rpc(STARTUP_RPC)
      unsubscribe = rpc.events.on("changed", (event) => {
        if (!location || !event.location || event.location.directory !== location.directory ||
          event.location.workspaceID !== location.workspaceID) return
        revision++
        accept(event.data)
      }, { signal: abort.signal })
      const queried = revision
      void rpc.status({}, { location, signal: abort.signal }).then((value) => {
        if (revision === queried) accept(value)
      }).catch(() => {})
    } catch {}
  }
  return { dispose() { disposed = true; abort.abort(); unsubscribe?.() } }
}
