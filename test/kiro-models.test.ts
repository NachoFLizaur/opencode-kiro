import type { Model } from "@opencode/plugin"
import { readdirSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, test } from "vitest"
import { loadKiroModels } from "../scripts/kiro-models"
import {
  BUNDLED_KIRO_MODELS,
  bundledModelInfo,
  bundledModelInfos,
  effortSettings,
} from "../src/server/kiro-models"

const IDS = [
  "amazon-ergo",
  "auto",
  "claude-fable-5.1",
  "claude-fable-5.2",
  "claude-haiku-4.5",
  "claude-haiku-5.5",
  "claude-opus-4.5",
  "claude-opus-4.6",
  "claude-opus-4.7",
  "claude-opus-4.8",
  "claude-opus-5",
  "claude-opus-5.5",
  "claude-sonnet-4.5",
  "claude-sonnet-4.6",
  "claude-sonnet-5",
  "claude-sonnet-5.5",
  "claude-sonnet-5.6",
  "deepseek-3.2",
  "glm-5",
  "gpt-5.6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-6-luna",
  "gpt-6.2-astra",
  "grok-4.7",
  "kimi-k3",
  "minimax-m2.1",
  "minimax-m2.5",
  "qwen3-coder-next",
]

const NO_PDF_IDS = [
  "amazon-ergo",
  "auto",
  "deepseek-3.2",
  "glm-5",
  "kimi-k3",
  "minimax-m2.1",
  "minimax-m2.5",
  "qwen3-coder-next",
]

const PDF_IDS = [
  "claude-fable-5.1",
  "claude-fable-5.2",
  "claude-haiku-4.5",
  "claude-haiku-5.5",
  "claude-opus-4.5",
  "claude-opus-4.6",
  "claude-opus-4.7",
  "claude-opus-4.8",
  "claude-opus-5",
  "claude-opus-5.5",
  "claude-sonnet-4.5",
  "claude-sonnet-4.6",
  "claude-sonnet-5",
  "claude-sonnet-5.5",
  "claude-sonnet-5.6",
  "gpt-5.6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-6-luna",
  "gpt-6.2-astra",
  "grok-4.7",
]

const providerID = "kiro" as Model.Info["providerID"]

describe("Kiro model files", () => {
  const root = fileURLToPath(new URL("..", import.meta.url))
  const modelsDir = join(root, "models")

  test("bundled data equals the validated model files", () => {
    expect(BUNDLED_KIRO_MODELS).toEqual(loadKiroModels(modelsDir))
  })

  test("every TOML file maps to exactly one bundled entry", () => {
    const fileIds = readdirSync(modelsDir, { withFileTypes: true })
      .filter((file) => file.isFile() && file.name.endsWith(".toml"))
      .map((file) => file.name.slice(0, -5))
      .sort()
    const bundledIds = BUNDLED_KIRO_MODELS.map(({ id }) => id).sort()
    expect(fileIds).toEqual(bundledIds)
    expect(fileIds).toHaveLength(BUNDLED_KIRO_MODELS.length)
    expect(new Set(bundledIds).size).toBe(fileIds.length)
  })
})

describe("bundled Kiro models", () => {
  test("pins the twenty-nine unique ids in order and excludes runtime-only models", () => {
    const ids = BUNDLED_KIRO_MODELS.map((entry) => entry.id)
    expect(ids).toEqual(IDS)
    expect(new Set(ids).size).toBe(29)
    expect(ids).not.toContain("future-model")
  })

  test("every entry has the consumed metadata with positive limits", () => {
    for (const entry of BUNDLED_KIRO_MODELS) {
      for (const value of [entry.id, entry.name, entry.family]) {
        expect(typeof value).toBe("string")
        expect(value.length).toBeGreaterThan(0)
      }
      expect(entry.releaseDate).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      expect(Number.isFinite(Date.parse(entry.releaseDate))).toBe(true)
      expect(typeof entry.temperature).toBe("boolean")
      expect(entry.toolCall).toBe(true)
      expect(Array.isArray(entry.inputModalities)).toBe(true)
      expect(entry.inputModalities.length).toBeGreaterThan(0)
      for (const modality of entry.inputModalities) {
        expect(["text", "image", "pdf"]).toContain(modality)
      }
      expect(entry.outputModalities).toEqual(["text"])
      for (const limit of [entry.context, entry.output]) {
        expect(Number.isInteger(limit)).toBe(true)
        expect(limit).toBeGreaterThan(0)
      }
      expect(Array.isArray(entry.efforts)).toBe(true)
      expect(new Set(entry.efforts).size).toBe(entry.efforts.length)
      for (const effort of entry.efforts) {
        expect(typeof effort).toBe("string")
        expect(effort.length).toBeGreaterThan(0)
        expect(effort).not.toBe("null")
      }
    }
  })

  test("pins resolved values across model families", () => {
    const entries = new Map(BUNDLED_KIRO_MODELS.map((entry) => [entry.id, entry]))
    expect(entries.get("auto")).toEqual({
      id: "auto",
      name: "Auto",
      family: "claude-sonnet",
      releaseDate: "2025-09-17",
      temperature: true,
      toolCall: true,
      inputModalities: ["text", "image"],
      outputModalities: ["text"],
      context: 1000000,
      output: 64000,
      efforts: [],
    })
    expect(entries.get("claude-opus-4.6")).toEqual({
      id: "claude-opus-4.6",
      name: "Claude Opus 4.6",
      family: "claude-opus",
      releaseDate: "2026-02-04",
      temperature: true,
      toolCall: true,
      inputModalities: ["text", "image", "pdf"],
      outputModalities: ["text"],
      context: 1000000,
      output: 64000,
      efforts: ["low", "medium", "high", "max"],
    })
    expect(entries.get("gpt-5.6-luna")).toEqual({
      id: "gpt-5.6-luna",
      name: "GPT-5.6 Luna",
      family: "gpt-luna",
      releaseDate: "2026-07-09",
      temperature: true,
      toolCall: true,
      inputModalities: ["text", "image", "pdf"],
      outputModalities: ["text"],
      context: 986000,
      output: 64000,
      efforts: ["none", "low", "medium", "high", "xhigh", "max"],
    })
    expect(entries.get("qwen3-coder-next")).toEqual({
      id: "qwen3-coder-next",
      name: "Qwen3 Coder Next",
      family: "qwen-coder",
      releaseDate: "2026-02-03",
      temperature: true,
      toolCall: true,
      inputModalities: ["text"],
      outputModalities: ["text"],
      context: 256000,
      output: 16384,
      efforts: [],
    })
    expect(entries.get("claude-opus-4.7")).toMatchObject({
      releaseDate: "2026-04-14",
      temperature: false,
      output: 64000,
      efforts: ["low", "medium", "high", "xhigh", "max"],
    })
    expect(entries.get("claude-opus-5.5")).toMatchObject({
      releaseDate: "2026-09-22",
      output: 128000,
    })
    expect(entries.get("claude-sonnet-5.5")).toMatchObject({
      releaseDate: "2026-09-28",
      temperature: false,
      context: 1000000,
      output: 64000,
    })
    expect(entries.get("claude-sonnet-5.6")).toEqual({
      id: "claude-sonnet-5.6", name: "Claude Sonnet 5.6", family: "claude-sonnet", releaseDate: "2026-12-21",
      temperature: false, toolCall: true, context: 1000000, output: 64000,
      inputModalities: ["text", "image", "pdf"], outputModalities: ["text"],
      efforts: ["low", "medium", "high", "xhigh", "max"],
    })
    expect(entries.get("claude-sonnet-5")).toMatchObject({ releaseDate: "2026-06-29", output: 64000 })
    for (const id of ["claude-opus-4.8", "claude-opus-5"]) {
      expect(entries.get(id)).toMatchObject({ context: 1000000, output: 64000 })
    }
    expect(entries.get("amazon-ergo")).toMatchObject({
      name: "Ergo 1.0", family: "ergo", releaseDate: "2026-12-01",
      temperature: false, context: 1000000, output: 131072,
      inputModalities: ["text"], efforts: [],
    })
    expect(entries.get("claude-haiku-5.5")).toMatchObject({
      name: "Claude Haiku 5.5", family: "claude-haiku", releaseDate: "2026-10-07",
      temperature: false, context: 1000000, output: 128000,
      inputModalities: ["text", "image", "pdf"], efforts: ["low", "medium", "high", "xhigh", "max"],
    })
    expect(entries.get("gpt-6.2-astra")).toMatchObject({
      name: "GPT-6.2 Astra", family: "gpt-astra", releaseDate: "2026-11-17",
      temperature: false, context: 986000, output: 128000,
      inputModalities: ["text", "image", "pdf"], efforts: ["low", "medium", "high", "xhigh", "max"],
    })
    expect(entries.get("gpt-6-luna")).toMatchObject({
      name: "GPT-6 Luna", family: "gpt-luna", releaseDate: "2026-09-22",
      temperature: true, context: 986000, output: 128000,
      inputModalities: ["text", "image", "pdf"], efforts: ["none", "low", "medium", "high", "xhigh", "max"],
    })
    expect(entries.get("grok-4.7")).toMatchObject({
      name: "Grok 4.7", family: "grok", releaseDate: "2026-09-21",
      temperature: true, context: 500000, output: 64000,
      inputModalities: ["text", "image", "pdf"], efforts: ["low", "medium", "high", "xhigh"],
    })
    for (const [version, releaseDate] of [["5.1", "2026-09-01"], ["5.2", "2026-11-09"]]) {
      expect(entries.get(`claude-fable-${version}`)).toEqual({
        id: `claude-fable-${version}`, name: `Claude Fable ${version}`, family: "claude-fable", releaseDate,
        temperature: false, toolCall: true, context: 1000000, output: 64000,
        inputModalities: ["text", "image", "pdf"], outputModalities: ["text"],
        efforts: ["low", "medium", "high", "xhigh", "max"],
      })
    }
    expect(entries.get("kimi-k3")).toEqual({
      id: "kimi-k3", name: "Kimi K3", family: "kimi", releaseDate: "2026-07-16",
      temperature: false, toolCall: true, context: 1000000, output: 64000,
      inputModalities: ["text", "image"], outputModalities: ["text"], efforts: ["low", "high", "max"],
    })
    for (const id of ["gpt-5.6-sol", "gpt-5.6-terra"]) {
      expect(entries.get(id)).toMatchObject({ context: 986000, output: 64000, temperature: true })
    }
    expect(entries.get("deepseek-3.2")).toMatchObject({ context: 164000, output: 8192 })
    expect(entries.get("glm-5")).toMatchObject({ context: 200000, output: 131072 })
    expect(entries.get("minimax-m2.1")).toMatchObject({ family: "minimax-m", context: 196000, output: 8192 })
    expect(entries.get("minimax-m2.5")).toMatchObject({ family: "minimax-m", context: 196000, output: 8192 })
  })

  test("exactly twenty-one models accept PDFs", () => {
    const accepting = BUNDLED_KIRO_MODELS.filter((entry) => entry.inputModalities.includes("pdf"))
    expect(accepting.map((entry) => entry.id)).toEqual(PDF_IDS)
    for (const entry of accepting) expect(entry.inputModalities).toEqual(["text", "image", "pdf"])
    const others = BUNDLED_KIRO_MODELS.filter((entry) => !entry.inputModalities.includes("pdf"))
    expect(others.map((entry) => entry.id)).toEqual(NO_PDF_IDS)
  })

  test("engine v2 drops only the PDF input", () => {
    const models = bundledModelInfos(providerID)
    expect(bundledModelInfos(providerID, "v3")).toEqual(models)
    expect(bundledModelInfos(providerID, "v2")).toEqual(models.map((model) => ({
      ...model,
      capabilities: { ...model.capabilities, input: model.capabilities.input.filter((item) => item !== "pdf") },
    })))
  })

  test("converts every entry with host-normalized metadata and one zero cost tier", () => {
    const infos = bundledModelInfos(providerID)
    expect(infos.map((model) => model.id)).toEqual(IDS)
    for (const [index, model] of infos.entries()) {
      const entry = BUNDLED_KIRO_MODELS[index]
      expect(model.id).toBe(entry.id)
      expect(model.modelID).toBe(entry.id)
      expect(model.providerID).toBe(providerID)
      expect(model.name).toBe(entry.name)
      expect(model.family).toBe(entry.family)
      expect(model.capabilities).toEqual({
        tools: entry.toolCall,
        input: entry.inputModalities,
        output: entry.outputModalities,
        temperature: entry.temperature,
      })
      expect(model.time).toEqual({ released: Date.parse(entry.releaseDate) })
      expect(model.cost).toEqual([{ input: 0, output: 0, cache: { read: 0, write: 0 } }])
      expect(model.status).toBe("active")
      expect(model.enabled).toBe(true)
      expect(model.limit).toEqual({ context: entry.context, output: entry.output })
      expect(model.limit).not.toHaveProperty("input")
      for (const field of ["canonical", "settings", "package", "headers", "body"]) {
        expect(model).not.toHaveProperty(field)
      }
    }
  })

  test("seeds exactly one effort-setting variant per supplied effort before discovery", () => {
    for (const entry of BUNDLED_KIRO_MODELS) {
      const model = bundledModelInfo(entry, providerID)
      expect(model.variants).toEqual(entry.efforts.map((effort) => ({
        id: effort,
        settings: { effort },
      })))
      expect(model.variants).toHaveLength(entry.efforts.length)
    }
    const luna = bundledModelInfos(providerID).find((model) => model.id === "gpt-5.6-luna")
    expect(luna?.variants[0]).toEqual({ id: "none", settings: { effort: "none" } })
  })

  test("does not invent variants for models without effort options", () => {
    const ids = bundledModelInfos(providerID)
      .filter((model) => model.variants.length === 0)
      .map((model) => model.id)
    expect(ids).toEqual([
      "amazon-ergo",
      "auto",
      "claude-haiku-4.5",
      "claude-opus-4.5",
      "claude-sonnet-4.5",
      "deepseek-3.2",
      "glm-5",
      "minimax-m2.1",
      "minimax-m2.5",
      "qwen3-coder-next",
    ])
  })

  test("effort settings preserve the supplied string", () => {
    expect(effortSettings("none")).toEqual({ effort: "none" })
    expect(effortSettings("xhigh")).toEqual({ effort: "xhigh" })
  })

  test("conversion creates independent nested records without changing bundled data", () => {
    const before = structuredClone(BUNDLED_KIRO_MODELS)
    const first = bundledModelInfos(providerID)
    const second = bundledModelInfos("other" as Model.Info["providerID"])
    for (const [index, model] of first.entries()) {
      const other = second[index]
      expect(other.providerID).toBe("other")
      expect(model).not.toBe(other)
      expect(model.capabilities).not.toBe(other.capabilities)
      expect(model.capabilities.input).not.toBe(BUNDLED_KIRO_MODELS[index].inputModalities)
      expect(model.capabilities.output).not.toBe(BUNDLED_KIRO_MODELS[index].outputModalities)
      expect(model.variants).not.toBe(other.variants)
      for (const [variantIndex, variant] of model.variants.entries()) {
        expect(variant).not.toBe(other.variants[variantIndex])
        expect(variant.settings).not.toBe(other.variants[variantIndex].settings)
      }
      expect(model.time).not.toBe(other.time)
      expect(model.cost).not.toBe(other.cost)
      expect(model.cost[0]).not.toBe(other.cost[0])
      expect(model.cost[0].cache).not.toBe(other.cost[0].cache)
      expect(model.limit).not.toBe(other.limit)
    }
    expect(BUNDLED_KIRO_MODELS).toEqual(before)
  })
})
