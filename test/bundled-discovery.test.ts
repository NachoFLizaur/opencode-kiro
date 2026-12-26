import { createKiroAcp, listModels, type KiroACPProvider, type ModelWithEfforts } from "kiro-acp-ai-provider"
import { beforeEach, expect, test, vi } from "vitest"
import { BUNDLED_KIRO_MODELS } from "../src/server/kiro-models"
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
  vi.spyOn(console, "error").mockImplementation(() => {})
  vi.mocked(listModels).mockReset()
  vi.mocked(createKiroAcp).mockReset().mockImplementation(() => ({
    languageModel: vi.fn(() => ({ async doStream() { return { stream: "sent" } }, async doGenerate() { return { text: "sent" } } })),
    shutdown: vi.fn(async () => {}),
  }) as unknown as KiroACPProvider)
})

test("an empty host catalogue has 29 configured Kiro routes before discovery answers", async () => {
  vi.mocked(listModels).mockReturnValue(new Promise(() => {}))
  const server = await setupServer()
  const catalog = providerEditor()
  server.transform(catalog.editor)
  const record = catalog.records.get("kiro")!
  expect([...record.models.keys()]).toEqual(BUNDLED_KIRO_MODELS.map((model) => model.id))
  expect(record.provider.package).toBe("aisdk:kiro-acp-ai-provider")
  expect(record.provider.integrationID).toBe("kiro")
  expect(record.provider.activation).toBe("auto")
  expect(record.provider.settings).toMatchObject({ cwd: "/project", agent: "opencode" })
  expect(record.provider.settings).not.toHaveProperty("contextWindows")
  expect(record.provider.settings).not.toHaveProperty("trustAllTools")
  expect(record.models.get("claude-haiku-5.5")!.limit).toEqual({ context: 1_000_000, output: 128_000 })
  for (const id of ["claude-fable-5.1", "claude-fable-5.2", "kimi-k3"]) {
    expect(record.models.get(id)?.limit).toEqual({ context: 1_000_000, output: 64_000 })
  }
})

test("account discovery removes stale bundled entries and adds new model ids without replacing the provider", async () => {
  let ready!: (models: ModelWithEfforts[]) => void
  vi.mocked(listModels).mockReturnValue(new Promise((resolve) => { ready = resolve }))
  const server = await setupServer()
  const catalog = providerEditor()
  server.transform(catalog.editor)
  const before = structuredClone(catalog.records.get("kiro")!.provider.settings!)
  const sdk = await server.sdk(before)
  const oldModel = await server.language(sdk, 500_000, {}, "grok-4.7") as {
    doStream(options: { prompt: unknown[] }): Promise<{ stream: ReadableStream }>
  }
  ready([{ modelId: "claude-haiku-5.5", name: "Haiku", runtimeEfforts: ["low"], baselineEffort: "low" },
    { modelId: "future-model", name: "Future", runtimeEfforts: [] }])
  await flush()
  const refreshed = providerEditor()
  server.transform(refreshed.editor)
  expect([...refreshed.records.get("kiro")!.models.keys()]).toEqual(["claude-haiku-5.5", "future-model"])
  expect(refreshed.records.get("kiro")!.models.get("claude-haiku-5.5")!.limit.context).toBe(1_000_000)
  expect(refreshed.records.get("kiro")!.provider.settings).toEqual(before)
  expect(await server.sdk(refreshed.records.get("kiro")!.provider.settings!)).toBe(sdk)
  expect(createKiroAcp).toHaveBeenCalledOnce()
  const result = await oldModel.doStream({ prompt: [] })
  await expect(result.stream.getReader().read()).rejects.toThrow('Kiro model "grok-4.7" is not available for the connected account')
})

test.each([true, false])("Claude Sonnet 5.6 keeps its bundled data only when the account has it: %s", async (listed) => {
  vi.mocked(listModels).mockResolvedValue([
    { modelId: listed ? "claude-sonnet-5.6" : "claude-sonnet-5.5", name: "Sonnet", runtimeEfforts: [] },
  ])
  const server = await setupServer()
  const catalog = providerEditor()
  server.transform(catalog.editor)
  const model = catalog.records.get("kiro")!.models.get("claude-sonnet-5.6")
  expect(model?.limit).toEqual(listed ? { context: 1_000_000, output: 64_000 } : undefined)
  expect(model?.capabilities.input).toEqual(listed ? ["text", "image", "pdf"] : undefined)
})

test("an authoritative empty inventory removes the bundled account model list", async () => {
  vi.mocked(listModels).mockResolvedValue([])
  const server = await setupServer()
  const catalog = providerEditor()
  server.transform(catalog.editor)
  expect(catalog.records.get("kiro")!.models.size).toBe(0)
})
