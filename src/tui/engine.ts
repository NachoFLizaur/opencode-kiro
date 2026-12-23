import type { Plugin } from "@opencode/plugin/tui"
import { createEffect, createMemo, createRoot, on, onCleanup } from "solid-js"
import type { LogoutLocation } from "./logout.js"
import { ENGINE_RPC } from "../engine-rpc.js"
import { STARTUP_RPC } from "../startup-rpc.js"

interface Notice {
  readonly message: string
  readonly variant: "info" | "warning"
  readonly duration: number
}

/** Only ready, validated SDK status becomes an engine notice. */
export function engineNotice(value: unknown): Notice | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const status = value as Record<string, unknown>
  if (status.ready !== true || (status.engine !== "v2" && status.engine !== "v3") ||
    (status.selection !== "explicit" && status.selection !== "default")) return undefined
  const message = `Engine ${status.engine} (${status.selection})`
  return typeof status.fallbackReason === "string" && status.fallbackReason ?
    { message: `${message}; fallback: ${status.fallbackReason}`, variant: "warning", duration: 10_000 } :
    { message, variant: "info", duration: 5_000 }
}

const locationKey = (location: LogoutLocation | undefined) =>
  location && `${location.directory}\0${location.workspaceID ?? ""}`

function watch(
  context: Plugin.Context,
  definition: typeof ENGINE_RPC | typeof STARTUP_RPC,
  accept: (value: unknown, location: string) => void
) {
  const rpc = context.client.rpc(definition)
  const abort = new AbortController()
  const active = () => locationKey(context.location)
  // Events and queries take turns, so a reply counts only if nothing newer happened.
  let turn = 0
  const query = (): void => {
    const current = ++turn
    const location = active()
    if (!context.location || !location) return
    void rpc.status({}, { location: { directory: context.location.directory }, signal: abort.signal }).then((value) => {
      if (current === turn) accept(value, location)
    }).catch(() => {})
  }
  const dispose = createRoot((dispose) => {
    onCleanup(() => { turn++; abort.abort() })
    onCleanup(context.data.on(`rpc.${definition.id}.changed`, (event) => {
      const location = locationKey(event.location)
      if (!location || location !== active()) return
      turn++
      accept(event.data, location)
    }))
    onCleanup(context.data.on("server.connected", query))
    createEffect(on(createMemo(active), query))
    return dispose
  })
  return { query, dispose }
}

/** Show engine and startup toasts for the active location, following reconnects, until disposed. */
export function watchNotices(context: Plugin.Context): () => void {
  if (typeof context.client?.rpc !== "function" || typeof context.ui.toast?.show !== "function") return () => {}
  const show = (notice: Notice) => context.ui.toast.show({ title: "Kiro", ...notice })
  const shown = new Map<string, string>()
  let starting: string | undefined
  let refresh: ReturnType<typeof setTimeout> | undefined
  const stop = () => { starting = undefined; clearTimeout(refresh) }
  // Toasts expire on their own, so this one is replaced shortly before that while its project is open.
  const showStarting = () => {
    if (starting !== locationKey(context.location)) return stop()
    show({ message: "Kiro is starting…", variant: "info", duration: 15_000 })
    refresh = setTimeout(showStarting, 14_000)
  }
  const engine = watch(context, ENGINE_RPC, (value, location) => {
    const notice = engineNotice(value)
    if (!notice || starting === location || shown.get(location) === notice.message) return
    shown.set(location, notice.message)
    show(notice)
  })
  const startup = watch(context, STARTUP_RPC, (value, location) => {
    const next = (value as { waiting?: unknown } | null)?.waiting
    if (typeof next !== "boolean") return
    if (starting !== location) stop()
    if (next === (starting === location)) return
    if (next) {
      starting = location
      // The engine line is shown again once the wait ends.
      shown.delete(location)
      showStarting()
    } else {
      stop()
      engine.query()
    }
  })
  return () => { startup.dispose(); engine.dispose(); stop() }
}
