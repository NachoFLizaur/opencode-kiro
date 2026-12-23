import { createKiroAcp, listModels, type KiroACPProvider } from "kiro-acp-ai-provider"
import { beforeEach, expect, test, vi } from "vitest"
import { flush, providerEditor, setupServer } from "./helpers/server-harness"

vi.mock("kiro-acp-ai-provider", () => ({
  ACPClient: class {
    async start() {}
    async stop() {}
    getEngineStatus() { return { engine: "v3", selection: "default", ready: true } }
  },
  createKiroAcp: vi.fn(), listModels: vi.fn(),
}))
beforeEach(() => {
  vi.mocked(createKiroAcp).mockReset().mockImplementation(() => ({
    languageModel: vi.fn(() => ({ marker: true })), shutdown: vi.fn(async () => {}),
  }) as unknown as KiroACPProvider)
  vi.mocked(listModels).mockReset().mockResolvedValue([])
})

test.each([undefined, "v2", "v3"])("discovery keeps one provider and per-model windows with engine %s", async (engine) => {
  let discovered!: () => void
  vi.mocked(listModels).mockReturnValue(new Promise((resolve) => {
    discovered = () => resolve([{ modelId: "model-a", name: "A", runtimeEfforts: [] }])
  }))
  const server = await setupServer(engine === undefined ? {} : { engine })
  const catalog = providerEditor()
  catalog.editor.models.update("kiro", "model-a", (model) => { model.limit.context = 200_000 })
  server.transform(catalog.editor)
  const before = structuredClone(catalog.records.get("kiro")!.provider.settings!)
  const first = await server.sdk(before) as KiroACPProvider
  await server.language(first, 200_000, { effort: "low" })
  discovered()
  await flush()
  server.transform(catalog.editor)
  const after = catalog.records.get("kiro")!.provider.settings!
  const second = await server.sdk(after) as KiroACPProvider
  await server.language(second, 300_000, { effort: "high" })
  expect(second).toBe(first)
  expect(createKiroAcp).toHaveBeenCalledOnce()
  expect(before).toEqual(after)
  expect(after).not.toHaveProperty("contextWindows")
  expect(first.languageModel).toHaveBeenNthCalledWith(1, "model-a", { effort: "low", contextWindow: 200_000 })
  expect(first.languageModel).toHaveBeenNthCalledWith(2, "model-a", { effort: "high", contextWindow: 300_000 })
  expect(first.shutdown).not.toHaveBeenCalled()
  await server.cleanup()
  expect(first.shutdown).toHaveBeenCalledOnce()
})

test("incoming window maps cannot split the provider cache", async () => {
  const server = await setupServer({ discover: false })
  const first = await server.sdk({ cwd: "/project", contextWindows: { "model-a": 100_000 } })
  const second = await server.sdk({ cwd: "/project", contextWindows: { "model-a": 200_000 } })
  expect(first).toBe(second)
  expect(createKiroAcp).toHaveBeenCalledExactlyOnceWith(expect.not.objectContaining({ contextWindows: expect.anything() }))
})

test.each([undefined, 0, -1, NaN, Infinity])("unknown/invalid model window %s leaves SDK window defaults intact", async (window) => {
  const server = await setupServer({ discover: false })
  const sdk = await server.sdk({}) as KiroACPProvider
  await server.language(sdk, window, { effort: "high" })
  expect(sdk.languageModel).toHaveBeenCalledExactlyOnceWith("model-a", { effort: "high" })
})

test("a positive model limit is forwarded even without an effort", async () => {
  const server = await setupServer({ discover: false })
  const sdk = await server.sdk({}) as KiroACPProvider
  await server.language(sdk, 128_000)
  expect(sdk.languageModel).toHaveBeenCalledExactlyOnceWith("model-a", { contextWindow: 128_000 })
})

test.each([undefined, "v3"])("provider and model settings cannot change the agent or engine %s", async (engine) => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {})
  const server = await setupServer({ discover: false, agent: "custom", ...(engine ? { engine } : {}) })
  const first = await server.sdk({ cwd: "/project", agent: "custom", ...(engine ? { engine } : {}) })
  expect(log).not.toHaveBeenCalled()
  expect(await server.sdk({ cwd: "/project", engine: "v2", agent: "" })).toBe(first)
  expect(await server.sdk({ cwd: "/project", agent: "other" })).toBe(first)
  expect(createKiroAcp).toHaveBeenCalledOnce()
  const settings = vi.mocked(createKiroAcp).mock.calls[0]![0]!
  expect(settings.agent).toBe("custom")
  expect(settings.engine).toBe(engine)
  expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("ignoring engine/agent"))
})

test("configured environment still reaches the provider", async () => {
  const server = await setupServer({ discover: false })
  await server.sdk({ cwd: "/project", env: { KIRO_PROFILE: "work" } })
  expect(createKiroAcp).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ env: { KIRO_PROFILE: "work" } }))
})

test("a configured context window wins over the model limit and stays out of the provider settings", async () => {
  const server = await setupServer({ discover: false })
  const catalog = providerEditor()
  const contextWindows = { "model-a": 100_000, "model-b": 0, "model-c": "large" }
  catalog.editor.update("kiro", (provider) => { provider.settings = { contextWindows } })
  server.transform(catalog.editor)
  const settings = catalog.records.get("kiro")!.provider.settings!
  expect(settings.contextWindows).toEqual(contextWindows)
  const sdk = await server.sdk(settings) as KiroACPProvider
  expect(await server.sdk({ ...settings, contextWindows: { "model-a": 50_000 } })).toBe(sdk)
  for (const model of ["model-a", "model-b", "model-c"]) await server.language(sdk, 128_000, settings, model)
  expect(vi.mocked(sdk.languageModel).mock.calls).toEqual([
    ["model-a", { contextWindow: 100_000 }],
    ["model-b", { contextWindow: 128_000 }],
    ["model-c", { contextWindow: 128_000 }],
  ])
  expect(createKiroAcp).toHaveBeenCalledExactlyOnceWith(expect.not.objectContaining({ contextWindows: expect.anything() }))
})

test.each(["v2", "V3", 3])("an ignored engine %j from provider or model settings is logged once", async (value) => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {})
  const server = await setupServer({ discover: false })
  for (let i = 0; i < 2; i++) await server.sdk({ cwd: "/project", engine: value })
  expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("ignoring engine/agent"))
  expect(createKiroAcp).toHaveBeenCalledExactlyOnceWith(expect.not.objectContaining({ engine: expect.anything() }))
})

test("a model known only from discovery has no window of its own until one is configured", async () => {
  const server = await setupServer()
  vi.mocked(listModels).mockResolvedValue([{ modelId: "future-model", name: "Future", runtimeEfforts: [] }])
  server.credentialChanged()
  await flush()
  const catalog = providerEditor()
  server.transform(catalog.editor)
  const { limit } = catalog.records.get("kiro")!.models.get("future-model")!
  const sdk = await server.sdk({}) as KiroACPProvider
  await server.language(sdk, limit.context, {}, "future-model", limit.output)
  await server.language(sdk, 200_000, {}, "future-model", 32_000)
  expect(vi.mocked(sdk.languageModel).mock.calls).toEqual([
    ["future-model", undefined],
    ["future-model", { contextWindow: 200_000 }],
  ])
})

test("Kiro's own window of a bundled model is used, whatever limit OpenCode or the user sets", async () => {
  const server = await setupServer({ discover: false })
  const sdk = await server.sdk({}) as KiroACPProvider
  for (const limit of [432_000, 1_000_000, undefined]) await server.language(sdk, limit, {}, "claude-opus-5.5", 128_000)
  await server.language(sdk, 432_000, { contextWindows: { "claude-opus-5.5": 500_000 } }, "claude-opus-5.5", 128_000)
  await server.language(sdk, 432_000, {}, "claude-unbundled", 128_000)
  expect(vi.mocked(sdk.languageModel).mock.calls).toEqual([
    ["claude-opus-5.5", { contextWindow: 1_000_000 }],
    ["claude-opus-5.5", { contextWindow: 1_000_000 }],
    ["claude-opus-5.5", { contextWindow: 1_000_000 }],
    ["claude-opus-5.5", { contextWindow: 500_000 }],
    ["claude-unbundled", { contextWindow: 432_000 }],
  ])
})

test("the host's default limit is no window for a model that no list confirms", async () => {
  const server = await setupServer()
  vi.mocked(listModels).mockReturnValue(new Promise(() => {}))
  const sdk = await server.sdk({}) as KiroACPProvider
  const model = async (id: string, context: number, output: number) => {
    await server.language(sdk, context, {}, id, output)
    return vi.mocked(sdk.languageModel).mock.lastCall![1]
  }
  server.raw.integration.connection.active.mockResolvedValue(undefined)
  server.credentialChanged()
  await flush()
  expect(await model("own-model", 200_000, 32_000)).toBeUndefined()
  expect(await model("own-model", 200_000, 16_000)).toEqual({ contextWindow: 200_000 })
  expect(await model("own-model", 150_000, 32_000)).toEqual({ contextWindow: 150_000 })

  vi.mocked(listModels).mockResolvedValue([{ modelId: "own-model", name: "Own", runtimeEfforts: [] }])
  server.raw.integration.connection.active.mockResolvedValue({ integrationID: "kiro" })
  server.credentialChanged()
  await flush()
  expect(await model("own-model", 200_000, 32_000)).toEqual({ contextWindow: 200_000 })
  expect(await model("other-model", 200_000, 32_000)).toBeUndefined()
})

test("only the host's exact default counts as unknown without a list", async () => {
  const server = await setupServer({ discover: false })
  const sdk = await server.sdk({}) as KiroACPProvider
  await server.language(sdk, 200_000, {}, "model-a", 32_000)
  await server.language(sdk, 200_000, { contextWindows: { "model-a": 200_000 } }, "model-a", 32_000)
  await server.language(sdk, 200_000, {}, "model-a", 64_000)
  await server.language(sdk, 200_000, {}, "claude-sonnet-4.5", 32_000)
  expect(vi.mocked(sdk.languageModel).mock.calls).toEqual([
    ["model-a", undefined],
    ["model-a", { contextWindow: 200_000 }],
    ["model-a", { contextWindow: 200_000 }],
    ["claude-sonnet-4.5", { contextWindow: 200_000 }],
  ])
})
