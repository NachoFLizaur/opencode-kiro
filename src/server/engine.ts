import type { KiroACPProvider } from "kiro-acp-ai-provider"
import type { Plugin } from "@opencode/plugin"
import { ENGINE_RPC } from "../engine-rpc.js"

export interface EngineStatus {
  engine: "v2" | "v3"
  selection: "default" | "explicit"
  ready: boolean
  fallbackReason?: string
}

/** Report changes through logs/RPC, never provider reloads; disposal disables notices. */
export function createEngineReporter(context: Plugin.Context) {
  let current: EngineStatus | undefined
  let disposed = false
  let emit: ((status: EngineStatus) => Promise<void>) | undefined
  return {
    read: () => current,
    dispose: () => { disposed = true; emit = undefined },
    async register(): Promise<() => Promise<void>> {
      if (typeof context.rpc?.register !== "function") return async () => {}
      try {
        const registration = await context.rpc.register(ENGINE_RPC, { status: async () => current ?? null })
        if (!disposed) emit = (status) => registration.events.emit("changed", { ...status })
        return async () => { emit = undefined; await registration.dispose() }
      } catch (error) {
        console.error("[opencode-kiro] engine notices unavailable; using the server log", error)
        return async () => {}
      }
    },
    report(status: EngineStatus | undefined) {
      if (disposed || !status || JSON.stringify(status) === JSON.stringify(current)) return
      current = status
      console.error(`[opencode-kiro] active engine: ${status.engine} (${status.selection})${status.fallbackReason ? `; fallback: ${status.fallbackReason}` : ""}`)
      void Promise.resolve().then(() => { if (!disposed) return emit?.(status) }).catch(() => {})
    },
  }
}

/** Observe startup without changing model results or receivers, ignoring unavailable status. */
export function observeEngineModel<T>(
  model: T,
  provider: KiroACPProvider,
  report: (status: EngineStatus | undefined) => void,
  beforeRequest?: () => void
): T {
  if (typeof model !== "object" || model === null) return model
  const methods = model as Record<string, unknown>
  if (!["doStream", "doGenerate"].some((key) => typeof methods[key] === "function")) return model
  return new Proxy(model, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver)
      if ((key === "doStream" || key === "doGenerate") && typeof value === "function") {
        return async (...args: unknown[]) => {
          beforeRequest?.()
          try { return await Reflect.apply(value, target, args) }
          finally {
            try { report(readEngineStatus(provider)) } catch {}
          }
        }
      }
      return value
    },
  })
}

/** Only ready, validated SDK status may become an active-engine claim. */
export function readEngineStatus(provider: KiroACPProvider): EngineStatus | undefined {
  if (typeof provider.getClient !== "function") return undefined
  const client = provider.getClient() as { getEngineStatus?: () => unknown }
  if (typeof client?.getEngineStatus !== "function") return undefined
  const status = client.getEngineStatus() as Partial<EngineStatus> | undefined
  if (status?.ready !== true || (status.engine !== "v2" && status.engine !== "v3") ||
    (status.selection !== "default" && status.selection !== "explicit")) return undefined
  return { engine: status.engine, selection: status.selection, ready: true,
    ...(typeof status.fallbackReason === "string" ? { fallbackReason: status.fallbackReason } : {}) }
}

/** Missing SDK status APIs preserve legacy catalogue behavior. */
export async function supportsEngineStatus(): Promise<boolean> {
  try {
    const sdk = await import("kiro-acp-ai-provider")
    return "ACPClient" in sdk && typeof sdk.ACPClient === "function" &&
      typeof (sdk.ACPClient.prototype as { getEngineStatus?: unknown } | undefined)?.getEngineStatus === "function"
  } catch {
    return false
  }
}

/** Resolve discovery without a prompt, preserving explicit choices and old-SDK defaults. */
export async function resolveDiscoveryEngine(
  cwd: string,
): Promise<EngineStatus | undefined> {
  const sdk = await import("kiro-acp-ai-provider")
  if (!("ACPClient" in sdk)) return undefined
  const client = new sdk.ACPClient({ cwd })
  const statusClient = client as typeof client & { getEngineStatus?: () => unknown }
  if (typeof statusClient.getEngineStatus !== "function") return undefined
  try {
    await client.start()
    const status = readEngineStatus({ getClient: () => client } as KiroACPProvider)
    if (!status) throw new Error("Kiro engine is not ready for discovery")
    return status
  } finally {
    await client.stop()
  }
}
