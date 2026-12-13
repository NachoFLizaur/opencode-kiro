import type { KiroACPProvider } from "kiro-acp-ai-provider"
import type { Plugin } from "@opencode/plugin"

export interface EngineStatus {
  engine: "v2" | "v3"
  selection: "default" | "explicit"
  ready: boolean
  fallbackReason?: string
}

/** Publish ready status once per change; cleanup disables late reports before metadata mutation. */
export function createEngineReporter(context: Plugin.Context) {
  let current: EngineStatus | undefined
  let disposed = false
  return {
    read: () => current,
    dispose: () => { disposed = true },
    report(status: EngineStatus | undefined) {
      if (disposed || !status || JSON.stringify(status) === JSON.stringify(current)) return
      current = status
      console.error(`[opencode-kiro] active engine: ${status.engine} (${status.selection})${status.fallbackReason ? `; fallback: ${status.fallbackReason}` : ""}`)
      void context.integration.reload().catch(() => {})
    },
  }
}

/** Observe startup after model calls without altering their results or receiver; old SDKs make no status claim. */
export function observeEngineModel<T>(model: T, provider: KiroACPProvider, report: (status: EngineStatus | undefined) => void): T {
  if (typeof model !== "object" || model === null) return model
  const methods = model as Record<string, unknown>
  if (!["doStream", "doGenerate"].some((key) => typeof methods[key] === "function")) return model
  return new Proxy(model, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver)
      if ((key === "doStream" || key === "doGenerate") && typeof value === "function") {
        return async (...args: unknown[]) => {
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

/** Preserve other integration metadata while publishing the last ready engine for the TUI. */
export function writeEngineStatus(ref: { id: string; name: string }, status: EngineStatus | undefined): void {
  if (!status) return
  const target = ref as typeof ref & { metadata?: Record<string, unknown> }
  target.metadata = { ...target.metadata, kiroEngine: status }
}

/** Read only ready, validated SDK status; an older SDK or unstarted client yields no active-engine claim. */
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

/** Resolve discovery without a prompt; explicit engines bypass the probe, old SDKs retain their default. */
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
