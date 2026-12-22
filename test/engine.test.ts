import type { KiroACPProvider } from "kiro-acp-ai-provider"
import { createKiroAcp, listModels } from "kiro-acp-ai-provider"
import { beforeEach, describe, expect, test, vi } from "vitest"
import { providerEditor, setupServer } from "./helpers/server-harness"
import { BUNDLED_KIRO_MODELS } from "../src/server/kiro-models"

vi.mock("kiro-acp-ai-provider", () => ({ createKiroAcp: vi.fn(), listModels: vi.fn() }))

const factory = vi.mocked(createKiroAcp)
const models = vi.mocked(listModels)

beforeEach(() => {
  factory.mockReset().mockImplementation(() => ({ shutdown: vi.fn(async () => {}) }) as unknown as KiroACPProvider)
  models.mockReset().mockResolvedValue([{ modelId: "model-a", name: "Model A", runtimeEfforts: [] }])
})

describe("engine provider settings", () => {
  test.each(["v2", "v3"])("forwards engine %s through the provider transform and factory", async (engine) => {
    const server = await setupServer({ engine })
    const provider = providerEditor()
    server.transform(provider.editor)
    const settings = provider.records.get("kiro")!.provider.settings!

    expect(settings.engine).toBe(engine)
    await server.sdk({ ...settings, fetch: () => {} })
    expect(factory).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ engine, cwd: server.directory }))
  })

  test.each([undefined, null, "", "V3", "v4", 3, true, {}, ["v3"]])(
    "omits an absent or invalid engine %j from the provider and factory",
    async (engine) => {
      const server = await setupServer({ engine })
      const provider = providerEditor()
      server.transform(provider.editor)
      const settings = provider.records.get("kiro")!.provider.settings!

      expect(settings).not.toHaveProperty("engine")
      await server.sdk(settings)
      await server.sdk({ ...settings, cwd: `${server.directory}/direct`, engine })
      expect(factory).toHaveBeenCalledTimes(2)
      for (const [input] of factory.mock.calls) expect(input).not.toHaveProperty("engine")
    },
  )

  test("shares one provider across effort variants and foreign engine settings", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const server = await setupServer({ engine: "v3" })
    const providers = []
    for (const [index, engine] of [undefined, "v2", "v3", "v3"].entries()) {
      providers.push(await server.sdk({
        cwd: server.directory,
        ...(engine === undefined ? {} : { engine }),
        effort: index === 3 ? "high" : "low",
      }))
    }
    expect(factory).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ engine: "v3" }))
    expect(new Set(providers).size).toBe(1)
  })

  test.each(["disabled", "pending", "rejected", "empty"])(
    "configures the provider when discovery is %s",
    async (discovery) => {
      if (discovery === "pending") models.mockImplementation(() => new Promise(() => {}))
      if (discovery === "rejected") models.mockRejectedValue(new Error("discovery unavailable"))
      if (discovery === "empty") models.mockResolvedValue([])
      vi.spyOn(console, "error").mockImplementation(() => {})
      const stall = { afterMs: 5_000, live: "off" }
      const server = await setupServer({ engine: "v3", discover: discovery !== "disabled", agent: "custom", mcpTimeout: 12, stall })
      const provider = providerEditor()
      provider.editor.models.update("kiro", "catalog-a", (model) => {
        model.name = "Catalog A"
        model.settings = { effort: "high" }
      })
      provider.editor.update("kiro", (info) => {
        info.settings = { retained: true, contextWindows: { "model-a": 200_000 } }
      })
      server.transform(provider.editor)
      const settings = provider.records.get("kiro")!.provider.settings!

      expect(settings).toEqual({
        retained: true, contextWindows: { "model-a": 200_000 }, cwd: server.directory,
        engine: "v3", agent: "custom", mcpTimeout: 12, stall, instance: expect.any(String),
      })
      expect(provider.records.get("kiro")!.models.size).toBe(discovery === "empty" ? 0 : BUNDLED_KIRO_MODELS.length)
      await server.sdk(settings)
      expect(factory).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        cwd: server.directory,
        engine: "v3", agent: "custom", mcpTimeout: 12, stall,
      }))
      expect(factory.mock.calls[0]![0]).not.toHaveProperty("retained")
      expect(factory.mock.calls[0]![0]).not.toHaveProperty("contextWindows")
      if (discovery === "disabled") expect(models).not.toHaveBeenCalled()
    },
  )

  test("an explicit engine configures the bundled provider before discovery", async () => {
    const server = await setupServer({ engine: "v3", discover: false })
    const provider = providerEditor()
    server.transform(provider.editor)

    expect(provider.records.get("kiro")!.models.size).toBe(BUNDLED_KIRO_MODELS.length)
    const settings = provider.records.get("kiro")!.provider.settings!
    expect(settings).toMatchObject({ engine: "v3", cwd: server.directory, agent: "opencode", mcpTimeout: 45 })
    expect(settings).not.toHaveProperty("contextWindows")
    await server.sdk(settings)
    expect(factory).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ engine: "v3" }))
  })
})
