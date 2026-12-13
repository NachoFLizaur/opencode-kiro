import type { KiroACPProvider } from "kiro-acp-ai-provider"

export interface EngineStatus {
  engine: "v2" | "v3"
  selection: "default" | "explicit"
  ready: boolean
  fallbackReason?: string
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
