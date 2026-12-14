import { ACPClient, createKiroAcp, listModels } from "kiro-acp-ai-provider"
import type { KiroACPProvider } from "kiro-acp-ai-provider"
import { afterEach, expect, test, vi } from "vitest"
import { flush, providerEditor, setupServer } from "./helpers/server-harness"
import { BUNDLED_KIRO_MODELS } from "../src/server/kiro-models"

vi.mock("kiro-acp-ai-provider", () => ({
  ACPClient: class {
    async start() {}
    async stop() {}
    getEngineStatus() { return { engine: "v3", selection: "default", ready: true } }
  },
  createKiroAcp: vi.fn(), listModels: vi.fn(),
}))

afterEach(() => vi.restoreAllMocks())

test("a cold catalog has a route before the default-engine probe or discovery finishes", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  let started!: () => void
  const start = new Promise<Awaited<ReturnType<ACPClient["start"]>>>((resolve) => {
    started = () => resolve({ agentInfo: { name: "fake", version: "1" }, agentCapabilities: {} })
  })
  vi.spyOn(ACPClient.prototype, "start").mockReturnValue(start)
  let listed!: () => void
  vi.mocked(listModels).mockReturnValue(new Promise<Awaited<ReturnType<typeof listModels>>>((resolve) => {
    listed = () => resolve([{ modelId: "claude-haiku-5.5", name: "Haiku", runtimeEfforts: [] }])
  }))
  vi.mocked(createKiroAcp).mockReturnValue({ shutdown: vi.fn(async () => {}) } as unknown as KiroACPProvider)
  const server = await setupServer()
  const catalog = providerEditor()
  catalog.editor.models.update("kiro", "claude-haiku-5.5", () => {})
  const advertised = [...catalog.records.get("kiro")!.models.keys()]
  server.transform(catalog.editor)
  const settings = catalog.records.get("kiro")!.provider.settings

  expect(advertised).toEqual(["claude-haiku-5.5"])
  expect(catalog.records.get("kiro")!.provider.package,
    "provider.no-route: Model unavailable: kiro/claude-haiku-5.5").toBe("aisdk:kiro-acp-ai-provider")
  expect(settings).toMatchObject({ cwd: "/project", agent: "opencode", mcpTimeout: 45 })
  expect(settings).not.toHaveProperty("engine")
  expect(listModels).not.toHaveBeenCalled()
  expect(server.reload).not.toHaveBeenCalled()
  started()
  await flush()
  expect(listModels).toHaveBeenCalledExactlyOnceWith({ cwd: "/project", engine: "v3" })
  expect(server.reload).not.toHaveBeenCalled()
  expect(server.raw.integration.reload).not.toHaveBeenCalled()
  server.transform(catalog.editor)
  expect(catalog.records.get("kiro")!.provider.package).toBe("aisdk:kiro-acp-ai-provider")
  listed()
  await flush()
  expect(server.reload).toHaveBeenCalledOnce()
  expect(server.raw.integration.reload).not.toHaveBeenCalled()
  server.transform(catalog.editor)
  expect(catalog.records.get("kiro")!.provider.package).toBe("aisdk:kiro-acp-ai-provider")
})

test.each(["disabled", "failed", "empty"])("a status-capable SDK applies bundled and account routes when discovery is %s", async (mode) => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  vi.mocked(listModels).mockReset()
  if (mode === "failed") vi.mocked(listModels).mockRejectedValue(new Error("discovery unavailable"))
  else vi.mocked(listModels).mockResolvedValue([])
  const server = await setupServer({ discover: mode !== "disabled" })
  const catalog = providerEditor()
  catalog.editor.models.update("kiro", "claude-haiku-5.5", () => {})
  server.transform(catalog.editor)
  expect([...catalog.records.get("kiro")!.models.keys()]).toEqual(mode === "empty" ? [] : BUNDLED_KIRO_MODELS.map((model) => model.id))
  expect(catalog.records.get("kiro")!.provider.package).toBe("aisdk:kiro-acp-ai-provider")
  expect(catalog.records.get("kiro")!.provider.integrationID).toBe("kiro")
  expect(catalog.records.get("kiro")!.provider.settings).not.toHaveProperty("engine")
})
