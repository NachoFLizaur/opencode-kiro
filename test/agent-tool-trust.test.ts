import { ACPClient, createKiroAcp, listModels, type KiroACPProvider } from "kiro-acp-ai-provider"
import { beforeEach, expect, test, vi } from "vitest"
import { providerEditor, setupServer } from "./helpers/server-harness"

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
  vi.mocked(createKiroAcp).mockReset().mockImplementation(() => ({ shutdown: vi.fn(async () => {}) }) as unknown as KiroACPProvider)
  vi.mocked(listModels).mockReset().mockResolvedValue([{ modelId: "model-a", name: "A", runtimeEfforts: [] }])
})

test.each([undefined, "v3", "v2"])("configured-agent engine %s does not request blanket tool trust", async (engine) => {
  const server = await setupServer(engine === undefined ? {} : { engine })
  const catalog = providerEditor()
  server.transform(catalog.editor)
  const settings = catalog.records.get("kiro")!.provider.settings!
  expect(settings.agent).toBe("opencode")
  expect(settings).not.toHaveProperty("trustAllTools")
  await server.sdk(settings)
  expect(createKiroAcp).toHaveBeenCalledOnce()
  expect(vi.mocked(createKiroAcp).mock.calls[0][0]).not.toHaveProperty("trustAllTools")
})

test("old provider and model settings cannot restore blanket tool trust", async () => {
  const server = await setupServer({ engine: "v3", discover: false })
  const catalog = providerEditor()
  catalog.editor.update("kiro", (provider) => { provider.settings = { trustAllTools: true, retained: true } })
  server.transform(catalog.editor)
  const settings = catalog.records.get("kiro")!.provider.settings!
  expect(settings).not.toHaveProperty("trustAllTools")
  expect(settings.retained).toBe(true)
  await server.sdk({ ...settings, trustAllTools: true })
  expect(vi.mocked(createKiroAcp).mock.calls[0][0]).not.toHaveProperty("trustAllTools")
})

test("default selection resolved to v2 still configures an agent without blanket trust", async () => {
  const prototype = ACPClient.prototype as unknown as { getEngineStatus(): {
    engine: "v2" | "v3"; selection: "default"; ready: boolean; fallbackReason?: string
  } }
  vi.spyOn(prototype, "getEngineStatus").mockReturnValue({ engine: "v2", selection: "default", ready: true, fallbackReason: "v3 unavailable" })
  const server = await setupServer()
  expect(listModels).toHaveBeenCalledExactlyOnceWith({ cwd: "/project", engine: "v2" })
  const catalog = providerEditor()
  server.transform(catalog.editor)
  const settings = catalog.records.get("kiro")!.provider.settings!
  expect(settings.agent).toBe("opencode")
  expect(settings).not.toHaveProperty("engine")
  expect(settings).not.toHaveProperty("trustAllTools")
  await server.sdk(settings)
  expect(vi.mocked(createKiroAcp).mock.calls[0][0]).not.toHaveProperty("trustAllTools")
})

test("an ignored trust flag cannot split the configured-agent provider cache", async () => {
  const server = await setupServer({ discover: false })
  const first = await server.sdk({ agent: "opencode", trustAllTools: true })
  const second = await server.sdk({ agent: "opencode", trustAllTools: false })
  expect(first).toBe(second)
  expect(createKiroAcp).toHaveBeenCalledOnce()
})
