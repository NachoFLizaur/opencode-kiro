import type { Model } from "@opencode/plugin"
import type { BundledKiroModel } from "../../scripts/kiro-models"
// Model data is inlined at build time; no files are read at runtime.
import models from "virtual:kiro-models"

export type { BundledKiroModel } from "../../scripts/kiro-models"

export const BUNDLED_KIRO_MODELS: readonly BundledKiroModel[] = models

export function effortSettings(effort: string): { effort: string } {
  return { effort }
}

export function bundledModelInfo(
  entry: BundledKiroModel,
  providerID: Model.Info["providerID"],
  engine?: "v2" | "v3",
): Model.Info {
  const capabilities = {
    tools: entry.toolCall,
    // Kiro's v2 engine cannot read PDFs.
    input: entry.inputModalities.filter((item) => engine !== "v2" || item !== "pdf"),
    output: [...entry.outputModalities],
    temperature: entry.temperature,
  }
  // Subscription credit multipliers cannot be represented as token costs.
  const zero = 0 as Model.Info["cost"][number]["input"]
  return {
    id: entry.id as Model.ID,
    modelID: entry.id as Model.ID,
    providerID,
    name: entry.name,
    family: entry.family as Model.Family,
    capabilities,
    variants: entry.efforts.map((effort) => ({
      id: effort as Model.VariantID,
      settings: effortSettings(effort),
    })),
    time: { released: Date.parse(entry.releaseDate) },
    cost: [{ input: zero, output: zero, cache: { read: zero, write: zero } }],
    status: "active",
    enabled: true,
    limit: { context: entry.context, output: entry.output },
  }
}

export function bundledModelInfos(providerID: Model.Info["providerID"], engine?: "v2" | "v3"): Model.Info[] {
  return BUNDLED_KIRO_MODELS.map((entry) => bundledModelInfo(entry, providerID, engine))
}
