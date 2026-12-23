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

const calls: Array<{ prompt: string; time: number }> = []
let probes: Array<{ reject(error: unknown): void }> = []
beforeEach(() => {
  calls.length = 0
  probes = []
  vi.spyOn(console, "error").mockImplementation(() => {})
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
  vi.mocked(listModels).mockReset().mockImplementation(() => new Promise<ModelWithEfforts[]>((_resolve, reject) => { probes.push({ reject }) }))
  vi.mocked(createKiroAcp).mockReset().mockImplementation(() => ({
    languageModel() { return { async doStream(options: { prompt: string }) {
      calls.push({ prompt: options.prompt, time: performance.now() })
      return { stream: new ReadableStream({ start(controller) { controller.enqueue("answered"); controller.close() } }) }
    } } },
    shutdown: vi.fn(async () => {}),
  }) as unknown as KiroACPProvider)
})

async function reader(server: Awaited<ReturnType<typeof setupServer>>, prompt: string) {
  const catalog = providerEditor()
  server.transform(catalog.editor)
  const sdk = await server.sdk(catalog.records.get("kiro")!.provider.settings!)
  const language = await server.language(sdk, 1_000_000, {}, "claude-haiku-5.5") as {
    doStream(options: { prompt: string }): Promise<{ stream: ReadableStream<string> }>
  }
  return (await language.doStream({ prompt })).stream.getReader()
}

test("a queued message survives repeated failed discovery and is answered once within its own wait", async () => {
  const server = await setupServer()
  await vi.advanceTimersByTimeAsync(1_500)
  const first = await reader(server, "first message")
  const outcome = first.read().then((item) => ({ value: item.value }), (error: Error) => ({ error: error.message }))
  await flush()
  await vi.advanceTimersByTimeAsync(2_500)
  probes[0].reject(new Error("temporary discovery failure"))
  await flush()
  await vi.advanceTimersByTimeAsync(5_000)
  expect(probes).toHaveLength(2)
  await vi.advanceTimersByTimeAsync(4_000)
  probes[1].reject(new Error("temporary discovery failure"))
  await flush()
  await vi.advanceTimersByTimeAsync(20_000)
  expect(probes).toHaveLength(3)
  await vi.advanceTimersByTimeAsync(5_000)
  probes[2].reject(new Error("temporary discovery failure"))
  await flush()
  expect(calls).toEqual([])
  await vi.advanceTimersByTimeAsync(23_500)
  expect(await outcome).toEqual({ value: "answered" })
  expect(calls).toEqual([{ prompt: "first message", time: 61_500 }])
  expect(calls[0].time - 1_500).toBeLessThanOrEqual(60_000)
  await first.cancel()
  await vi.advanceTimersByTimeAsync(36_500)
  expect(probes).toHaveLength(4)
  await vi.advanceTimersByTimeAsync(7_000)
  probes[3].reject(new Error("temporary discovery failure"))
  await flush()
  expect(calls).toHaveLength(1)
  expect(createKiroAcp).toHaveBeenCalledOnce()
})

test.each(["Not logged in", "No supported Kiro engine: unavailable"])("a final cause after a transient failure still refuses dispatch: %s", async (message) => {
  const server = await setupServer()
  const first = await reader(server, "refused")
  const failure = first.read().then(() => undefined, (error) => error)
  await vi.advanceTimersByTimeAsync(4_000)
  probes[0].reject(new Error("temporary discovery failure"))
  await flush()
  await vi.advanceTimersByTimeAsync(5_000)
  const cause = new Error(message)
  probes[1].reject(cause)
  expect(await failure).toBe(cause)
  await vi.advanceTimersByTimeAsync(120_000)
  expect(calls).toEqual([])
})

test("cancellation after a transient reply prevents deadline fallback and later give-up dispatch", async () => {
  const server = await setupServer()
  const first = await reader(server, "cancelled")
  const pending = first.read()
  await vi.advanceTimersByTimeAsync(4_000)
  probes[0].reject(new Error("temporary discovery failure"))
  await flush()
  await first.cancel()
  expect(await pending).toEqual({ done: true, value: undefined })
  await vi.advanceTimersByTimeAsync(300_000)
  expect(calls).toEqual([])
})

test("an account change clears the previous account's transient-reply fallback", async () => {
  const server = await setupServer({}, "/project", undefined, { type: "credential", id: "before", label: "Before", method: "oauth" })
  const first = await reader(server, "old account")
  const cancelled = first.read().then(() => undefined, (error) => error)
  await vi.advanceTimersByTimeAsync(4_000)
  probes[0].reject(new Error("temporary discovery failure"))
  await flush()
  server.raw.integration.connection.active.mockResolvedValue({ type: "credential", id: "after", label: "After", method: "oauth" })
  server.credentialChanged()
  await expect(cancelled).resolves.toMatchObject({ message: "The Kiro connection selected in OpenCode changed during startup; send this message again." })
  const next = await reader(server, "new account without a reply")
  const outcome = next.read().then(() => undefined, (error: Error) => error.message)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(await outcome).toContain("Kiro did not become ready within 60 seconds")
  expect(calls).toEqual([])
})

test("an account switch without a credential event refuses the deadline fallback", async () => {
  const server = await setupServer({}, "/project", undefined, { type: "credential", id: "before", label: "Before", method: "oauth" })
  await vi.advanceTimersByTimeAsync(30_000)
  const first = await reader(server, "old account")
  const outcome = first.read().then(() => undefined, (error: Error) => error.message)
  await flush()
  probes[0].reject(new Error("temporary discovery failure"))
  await flush()
  await vi.advanceTimersByTimeAsync(5_000)
  expect(probes).toHaveLength(2)
  server.raw.integration.connection.active.mockResolvedValue({ type: "credential", id: "after", label: "After", method: "oauth" })
  await vi.advanceTimersByTimeAsync(55_000)
  expect(await outcome).toBe("The Kiro connection selected in OpenCode changed during startup; send this message again.")
  expect(calls).toEqual([])
})

test("an account check that never answers cannot hold the deadline fallback open", async () => {
  const server = await setupServer()
  await vi.advanceTimersByTimeAsync(30_000)
  const first = await reader(server, "queued")
  const outcome = first.read().then(() => undefined, (error: Error) => error.message)
  await flush()
  probes[0].reject(new Error("temporary discovery failure"))
  await flush()
  await vi.advanceTimersByTimeAsync(5_000)
  server.raw.integration.connection.active.mockReturnValue(new Promise(() => {}))
  await vi.advanceTimersByTimeAsync(60_000)
  expect(await outcome).toContain("Kiro did not become ready within 60 seconds")
  expect(calls).toEqual([])
})
