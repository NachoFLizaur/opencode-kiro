import { createKiroAcp, listModels, type KiroACPProvider, type ModelWithEfforts } from "kiro-acp-ai-provider"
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

const MISSING_CLI = "No kiro-cli executable on an absolute PATH entry outside the current directory"
const inventory: ModelWithEfforts[] = [{ modelId: "claude-haiku-5.5", name: "Haiku", runtimeEfforts: [] }]
const calls: string[] = []
let probes: Array<{ resolve(models: ModelWithEfforts[]): void; reject(error: unknown): void }> = []

beforeEach(() => {
  calls.length = 0
  probes = []
  vi.spyOn(console, "error").mockImplementation(() => {})
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
  vi.mocked(listModels).mockReset().mockImplementation(() => new Promise((resolve, reject) => { probes.push({ resolve, reject }) }))
  vi.mocked(createKiroAcp).mockReset().mockImplementation(() => ({
    languageModel() {
      return { async doStream(options: { prompt: string }) {
        calls.push(options.prompt)
        return { stream: new ReadableStream({ start(controller) { controller.enqueue("answered"); controller.close() } }) }
      } }
    },
    shutdown: vi.fn(async () => {}),
  }) as unknown as KiroACPProvider)
})

type Server = Awaited<ReturnType<typeof setupServer>>

async function send(server: Server, prompt: string, options: { env?: Record<string, string>; signal?: AbortSignal } = {}) {
  const catalog = providerEditor()
  server.transform(catalog.editor)
  const settings = { ...catalog.records.get("kiro")!.provider.settings!, ...(options.env ? { env: options.env } : {}) }
  const language = await server.language(await server.sdk(settings), 1_000_000, settings, "claude-haiku-5.5") as {
    doStream(options: { prompt: string; abortSignal?: AbortSignal }): Promise<{ stream: ReadableStream<string> }>
  }
  const reader = (await language.doStream({ prompt, abortSignal: options.signal })).stream.getReader()
  try { return (await reader.read()).value }
  catch (error) { return error }
  finally { await reader.cancel().catch(() => {}) }
}

test("a missing kiro-cli fails waiting messages at once and schedules no further attempt", async () => {
  const server = await setupServer()
  const waiting = send(server, "waiting")
  await flush()
  const cause = new Error(MISSING_CLI)
  probes[0].reject(cause)
  expect(await waiting).toBe(cause)
  expect(performance.now()).toBe(0)
  await vi.advanceTimersByTimeAsync(300_000)
  expect(probes).toHaveLength(1)
  expect(calls).toEqual([])
})

test("a missing kiro-cli still sends messages whose provider has its own environment", async () => {
  const server = await setupServer()
  const plain = send(server, "plain")
  await flush()
  const waiting = send(server, "own environment", { env: { PATH: "/opt/kiro/bin" } })
  await flush()
  const cause = new Error(MISSING_CLI)
  probes[0].reject(cause)
  expect(await plain).toBe(cause)
  expect(await waiting).toBe("answered")
  expect(await send(server, "later", { env: { PATH: "/opt/kiro/bin" } })).toBe("answered")
  expect(calls).toEqual(["own environment", "later"])
  expect(probes).toHaveLength(1)
})
