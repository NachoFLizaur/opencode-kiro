import type { LogoutContext, IntegrationUpdatedEvent } from "./logout.js"

type EngineContext = Pick<LogoutContext, "location" | "data"> & {
  readonly ui: { readonly toast?: { show(options: { title: string; message: string; variant: "info" | "warning"; duration: number }): void } }
}

/** Accept only ready SDK metadata; malformed or old-SDK data never becomes an active-engine notice. */
export function engineNotice(value: unknown): { message: string; variant: "info" | "warning" } | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const status = value as Record<string, unknown>
  if (status.ready !== true || (status.engine !== "v2" && status.engine !== "v3") ||
    (status.selection !== "explicit" && status.selection !== "default")) return undefined
  const fallback = typeof status.fallbackReason === "string" && status.fallbackReason ? status.fallbackReason : undefined
  return { message: `Engine ${status.engine} (${status.selection})${fallback ? `; fallback: ${fallback}` : ""}`,
    variant: fallback ? "warning" : "info" }
}

/** Refresh location metadata before showing each changed engine once; missing toast API or disposal disables notices. */
export function createEngineWatcher(context: EngineContext) {
  let disposed = false
  let previous: string | undefined
  let chain = Promise.resolve()
  const handle = (event: IntegrationUpdatedEvent): void => {
    if (disposed || typeof context.ui.toast?.show !== "function") return
    const location = event.location ?? context.location
    if (context.location && location && (context.location.directory !== location.directory ||
      context.location.workspaceID !== location.workspaceID)) return
    chain = chain.then(async () => {
      if (disposed) return
      const data = context.data.location.integration
      data.invalidate(location)
      await data.sync(location)
      if (disposed) return
      const status = data.list(location)?.find((integration) => integration.id === "kiro")?.metadata?.kiroEngine
      const notice = engineNotice(status)
      if (!notice || previous === notice.message) return
      previous = notice.message
      context.ui.toast!.show({ title: "Kiro", ...notice, duration: notice.variant === "warning" ? 10_000 : 5_000 })
    }).catch(() => {})
  }
  return { handle, dispose: () => { disposed = true } }
}
