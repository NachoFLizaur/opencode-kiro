import { ACPClient, createKiroAcp, listModels, type KiroACPProvider, type ModelWithEfforts } from "kiro-acp-ai-provider"
import { beforeEach, expect, test, vi } from "vitest"
import type { Plugin } from "@opencode/plugin"
import { createStartupWatcher } from "../src/tui/engine"
import { flush, providerEditor, setupServer } from "./helpers/server-harness"
import { LOGGED_OUT_MESSAGES } from "./helpers/login-messages"

vi.mock("kiro-acp-ai-provider", () => ({
  ACPClient: class {
    async start() {}
    async stop() {}
    getEngineStatus() { return { engine: "v3", selection: "default", ready: true } }
  },
  createKiroAcp: vi.fn(), listModels: vi.fn(),
}))

const inventory: ModelWithEfforts[] = [{ modelId: "claude-haiku-5.5", name: "Haiku", runtimeEfforts: [] }]
const calls: Array<{ id: string; prompt: unknown; signal?: AbortSignal }> = []
let discover!: (models: ModelWithEfforts[]) => void
let rejectDiscovery!: (error: unknown) => void

beforeEach(() => {
  calls.length = 0
  vi.spyOn(console, "error").mockImplementation(() => {})
  vi.mocked(listModels).mockReset().mockImplementation(() => new Promise((resolve, reject) => { discover = resolve; rejectDiscovery = reject }))
  vi.mocked(createKiroAcp).mockReset().mockImplementation(() => ({
    languageModel(id: string) {
      return {
        async doStream(options: { prompt: unknown; abortSignal?: AbortSignal }) {
          calls.push({ id, prompt: options.prompt, signal: options.abortSignal })
          return { stream: new ReadableStream({ start(controller) { controller.enqueue("sent"); controller.close() } }) }
        },
        async doGenerate(options: { prompt: unknown; abortSignal?: AbortSignal }) {
          calls.push({ id, prompt: options.prompt, signal: options.abortSignal })
          return { text: "sent" }
        },
      }
    },
    shutdown: vi.fn(async () => {}),
  }) as unknown as KiroACPProvider)
})

type Language = {
  doStream(options: { prompt: string; abortSignal?: AbortSignal }): Promise<{ stream: ReadableStream<string> }>
  doGenerate(options: { prompt: string; abortSignal?: AbortSignal }): Promise<{ text: string }>
}

async function request(server: Awaited<ReturnType<typeof setupServer>>, sdk?: unknown, id = "claude-haiku-5.5") {
  const catalog = providerEditor()
  server.transform(catalog.editor)
  sdk ??= await server.sdk(catalog.records.get("kiro")!.provider.settings!)
  const language = await server.language(sdk, 1_000_000, {}, id) as Language
  return { language, sdk }
}

test("the queued first turn and the next turn share one provider across discovery", async () => {
  const server = await setupServer()
  const first = await request(server)
  const result = await first.language.doStream({ prompt: "first" })
  const reader = result.stream.getReader()
  const pending = reader.read()
  await flush()
  expect(calls).toEqual([])
  discover(inventory)
  expect(await pending).toEqual({ value: "sent", done: false })
  expect(await reader.read()).toEqual({ value: undefined, done: true })
  const next = await request(server)
  expect(next.sdk).toBe(first.sdk)
  const second = (await next.language.doStream({ prompt: "second" })).stream.getReader()
  expect(await second.read()).toMatchObject({ value: "sent" })
  await second.cancel()
  expect(calls.map(({ prompt }) => prompt)).toEqual(["first", "second"])
  expect(createKiroAcp).toHaveBeenCalledOnce()
})

test("engine resolution and discovery must both finish before the first send", async () => {
  let start!: (value: Awaited<ReturnType<ACPClient["start"]>>) => void
  vi.spyOn(ACPClient.prototype, "start").mockReturnValue(new Promise((resolve) => { start = resolve }))
  const server = await setupServer()
  const { language } = await request(server)
  const reader = (await language.doStream({ prompt: "first" })).stream.getReader()
  const pending = reader.read()
  await flush()
  expect(calls).toEqual([])
  expect(listModels).not.toHaveBeenCalled()
  start({ agentInfo: { name: "fake", version: "1" }, agentCapabilities: {} })
  await flush()
  expect(calls).toEqual([])
  discover(inventory)
  expect(await pending).toMatchObject({ value: "sent" })
  await reader.cancel()
})

test("several queued requests dispatch once in FIFO order", async () => {
  const server = await setupServer()
  const { language } = await request(server)
  const readers = await Promise.all(["one", "two", "three"].map(async (prompt) =>
    (await language.doStream({ prompt })).stream.getReader()))
  const pending = readers.map((reader) => reader.read())
  await flush()
  expect(calls).toEqual([])
  discover(inventory)
  expect(await Promise.all(pending)).toHaveLength(3)
  expect(calls.map(({ prompt }) => prompt)).toEqual(["one", "two", "three"])
  await Promise.all(readers.map((reader) => reader.cancel()))
})

test("reader cancellation without a host abort signal never sends the cancelled queued request", async () => {
  const server = await setupServer()
  const { language } = await request(server)
  const reader = (await language.doStream({ prompt: "cancelled" })).stream.getReader()
  const pending = reader.read()
  await flush()
  await reader.cancel()
  expect(await pending).toEqual({ done: true, value: undefined })
  discover(inventory)
  await flush()
  expect(calls).toEqual([])
})

test("an unconsumed or cancelled outer stream is dormant and cannot dispatch", async () => {
  const server = await setupServer()
  const { language } = await request(server)
  const result = await language.doStream({ prompt: "never consumed" })
  discover(inventory)
  await flush()
  expect(calls).toEqual([])
  await result.stream.cancel()
  expect(calls).toEqual([])
})

test("cancelling one waiter does not cancel another", async () => {
  const server = await setupServer()
  const { language } = await request(server)
  const first = (await language.doStream({ prompt: "cancelled" })).stream.getReader()
  const next = (await language.doStream({ prompt: "kept" })).stream.getReader()
  const reads = [first.read(), next.read()]
  await first.cancel()
  discover(inventory)
  await Promise.all(reads)
  expect(calls.map(({ prompt }) => prompt)).toEqual(["kept"])
  await next.cancel()
})

test.each([{ models: [] }, { models: inventory }])("a stale bundled model is rejected by name after account discovery (%j)", async ({ models }) => {
  const server = await setupServer()
  const { language } = await request(server, undefined, "grok-4.7")
  const reader = (await language.doStream({ prompt: "unavailable" })).stream.getReader()
  const outcome = expect(reader.read()).rejects.toThrow('Kiro model "grok-4.7" is not available')
  discover(models)
  await outcome
  expect(calls).toEqual([])
})

test.each(["Not logged in. Run 'kiro-cli login'", "No supported Kiro engine: unavailable"])(
  "startup failure preserves its cause: %s", async (message) => {
    const cause = new Error(message)
    vi.mocked(listModels).mockRejectedValue(cause)
    const server = await setupServer()
    const { language } = await request(server)
    const reader = (await language.doStream({ prompt: "failed" })).stream.getReader()
    await expect(reader.read()).rejects.toBe(cause)
    expect(calls).toEqual([])
  },
)

test("an engine probe refusal fails the queue without calling discovery or the model", async () => {
  const cause = new Error("No supported Kiro engine: both refused")
  vi.spyOn(ACPClient.prototype, "start").mockRejectedValue(cause)
  const server = await setupServer()
  const { language } = await request(server)
  const reader = (await language.doStream({ prompt: "failed" })).stream.getReader()
  await expect(reader.read()).rejects.toBe(cause)
  expect(listModels).not.toHaveBeenCalled()
  expect(calls).toEqual([])
})

test("sixty seconds bounds queued waiting and a late inventory never replays it", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
  const server = await setupServer()
  const { language } = await request(server)
  const reader = (await language.doStream({ prompt: "timed out" })).stream.getReader()
  const outcome = expect(reader.read()).rejects.toThrow("Kiro did not become ready within 60 seconds; this message was not sent")
  await vi.advanceTimersByTimeAsync(59_999)
  expect(calls).toEqual([])
  await vi.advanceTimersByTimeAsync(1)
  await outcome
  discover(inventory)
  await flush()
  expect(calls).toEqual([])
})

test("waiting longer than a second logs one starting line, not one per request", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
  const server = await setupServer()
  const { language } = await request(server)
  const readers = await Promise.all(["one", "two"].map(async (prompt) =>
    (await language.doStream({ prompt })).stream.getReader()))
  const pending = readers.map((reader) => reader.read())
  const log = vi.mocked(console.error)
  await vi.advanceTimersByTimeAsync(999)
  expect(log.mock.calls.filter(([line]) => String(line).includes("Kiro is starting…"))).toHaveLength(0)
  await vi.advanceTimersByTimeAsync(1)
  expect(log.mock.calls.filter(([line]) => String(line).includes("Kiro is starting…"))).toHaveLength(1)
  discover(inventory)
  await Promise.all(pending)
  await Promise.all(readers.map((reader) => reader.cancel()))
})

test("a later message in the same startup shows the notice again", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
  const server = await setupServer()
  const { language } = await request(server)
  const starting = () => vi.mocked(console.error).mock.calls.filter(([line]) => String(line).includes("Kiro is starting…")).length
  for (const shown of [1, 2]) {
    const reader = (await language.doStream({ prompt: "stopped" })).stream.getReader()
    const pending = reader.read()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(starting()).toBe(shown)
    await reader.cancel()
    await pending
  }
})

test.each(["queued", "sent"])("an abort settles the pending read of a %s message", async (stage) => {
  let cancelled: unknown
  vi.mocked(createKiroAcp).mockImplementation(() => ({
    languageModel: () => ({
      doStream: async () => {
        calls.push({ id: "", prompt: stage })
        return { stream: new ReadableStream({ cancel(reason) { cancelled = reason } }) }
      },
    }),
    shutdown: vi.fn(async () => {}),
  }) as unknown as KiroACPProvider)
  const server = await setupServer()
  const { language } = await request(server)
  const abort = new AbortController()
  const reader = (await language.doStream({ prompt: stage, abortSignal: abort.signal })).stream.getReader()
  const reason = new Error("stopped by the user")
  const outcome = expect(reader.read()).rejects.toBe(reason)
  await flush()
  if (stage === "sent") discover(inventory)
  await flush()
  abort.abort(reason)
  await outcome
  await flush()
  expect(calls).toHaveLength(stage === "sent" ? 1 : 0)
  expect(cancelled).toBe(stage === "sent" ? reason : undefined)
})

test("cancelling a sent message cancels the model's stream once", async () => {
  const cancel = vi.fn()
  let signal: AbortSignal | undefined
  vi.mocked(createKiroAcp).mockImplementation(() => ({
    languageModel: () => ({
      doStream: async (options: { abortSignal?: AbortSignal }) => {
        signal = options.abortSignal
        return { stream: new ReadableStream({ start(controller) { controller.enqueue("partial") }, cancel }) }
      },
    }),
    shutdown: vi.fn(async () => {}),
  }) as unknown as KiroACPProvider)
  const server = await setupServer()
  const { language } = await request(server)
  const reader = (await language.doStream({ prompt: "sent" })).stream.getReader()
  const first = reader.read()
  await flush()
  discover(inventory)
  expect(await first).toEqual({ value: "partial", done: false })
  const second = reader.read()
  await flush()
  await reader.cancel()
  expect(await second).toEqual({ value: undefined, done: true })
  expect(signal?.aborted).toBe(true)
  expect(cancel).toHaveBeenCalledOnce()
})

test("disposal rejects waiting requests and never sends after a late startup", async () => {
  const server = await setupServer()
  const { language } = await request(server)
  const reader = (await language.doStream({ prompt: "disposed" })).stream.getReader()
  const outcome = expect(reader.read()).rejects.toThrow("Kiro startup was cancelled")
  await server.cleanup()
  await outcome
  discover(inventory)
  await flush()
  expect(calls).toEqual([])
})

test("direct generation waits too, and a caller abort prevents its dispatch", async () => {
  const server = await setupServer()
  const { language } = await request(server)
  const abort = new AbortController()
  const pending = language.doGenerate({ prompt: "cancelled", abortSignal: abort.signal })
  const outcome = expect(pending).rejects.toMatchObject({ name: "AbortError" })
  abort.abort()
  await outcome
  discover(inventory)
  await flush()
  expect(calls).toEqual([])
})

test.each(["Not logged in. Run 'kiro-cli login'", "No supported Kiro engine: unavailable"])(
  "already-queued requests all fail with the original startup cause: %s", async (message) => {
    const server = await setupServer()
    const { language } = await request(server)
    const readers = await Promise.all(["one", "two"].map(async (prompt) =>
      (await language.doStream({ prompt })).stream.getReader()))
    const cause = new Error(message)
    const outcomes = readers.map((reader) => expect(reader.read()).rejects.toBe(cause))
    await flush()
    expect(calls).toEqual([])
    rejectDiscovery(cause)
    await Promise.all(outcomes)
    expect(calls).toEqual([])
  },
)

test("logout fails queued messages with the login cause before late discovery can release them", async () => {
  const server = await setupServer()
  const { language } = await request(server)
  const reader = (await language.doStream({ prompt: "old account" })).stream.getReader()
  const outcome = expect(reader.read()).rejects.toThrow("Not logged in. Run 'kiro-cli login' and connect Kiro.")
  server.raw.integration.connection.active.mockResolvedValue(undefined)
  server.credentialChanged()
  await outcome
  discover(inventory)
  await flush()
  expect(calls).toEqual([])
})

test("disabled discovery does not wait for an inventory that was deliberately skipped", async () => {
  const server = await setupServer({ discover: false })
  const { language } = await request(server)
  const reader = (await language.doStream({ prompt: "direct" })).stream.getReader()
  expect(await reader.read()).toMatchObject({ value: "sent" })
  expect(listModels).not.toHaveBeenCalled()
  await reader.cancel()
})

test("direct generation is released once after discovery", async () => {
  const server = await setupServer()
  const { language } = await request(server)
  const pending = language.doGenerate({ prompt: "generate" })
  await flush()
  expect(calls).toEqual([])
  discover(inventory)
  expect(await pending).toEqual({ text: "sent" })
  expect(calls.map(({ prompt }) => prompt)).toEqual(["generate"])
})

test("queue delay reaches the real startup RPC and native TUI show adapter once", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
  const handlers = new Map<string, Record<string, () => Promise<unknown>>>()
  const listeners = new Map<string, (event: { data: unknown; location: { directory: string } }) => void>()
  const rpc = {
    async register(definition: { id: string }, implementation: Record<string, () => Promise<unknown>>) {
      handlers.set(definition.id, implementation)
      return { dispose: async () => {}, events: { emit: async (_name: string, data: unknown) => {
        listeners.get(definition.id)?.({ data, location: { directory: "/project" } })
      } } }
    },
  } as unknown as Plugin.Context["rpc"]
  const server = await setupServer({}, "/project", rpc)
  const show = vi.fn()
  const watcher = createStartupWatcher({ location: { directory: "/project" }, ui: { toast: { show } },
    client: { rpc: (definition) => ({
      status: async () => handlers.get(definition.id)!.status!(),
      events: { on: (_name, handler) => { listeners.set(definition.id, handler); return () => { listeners.delete(definition.id) } } },
    }) } })
  const { language } = await request(server)
  const reader = (await language.doStream({ prompt: "first" })).stream.getReader()
  const pending = reader.read()
  await vi.advanceTimersByTimeAsync(1_000)
  expect(show).toHaveBeenCalledExactlyOnceWith({ title: "Kiro", message: "Kiro is starting…", variant: "info", duration: 3_000 })
  discover(inventory)
  await pending
  await flush()
  expect(show).toHaveBeenLastCalledWith({ title: "Kiro", message: "Engine v3 (default)", variant: "info", duration: 5_000 })
  await reader.cancel()
  watcher.dispose()
})

test("an account switch supersedes the old in-flight inventory instead of releasing new waiters", async () => {
  const server = await setupServer({}, "/project", undefined, { type: "credential", id: "old", label: "Old", method: "oauth" })
  const oldInventory = discover
  const { language } = await request(server)
  const oldReader = (await language.doStream({ prompt: "old account" })).stream.getReader()
  const oldOutcome = expect(oldReader.read()).rejects.toThrow("Kiro account changed during startup; retry this message.")
  server.raw.integration.connection.active.mockResolvedValue({ type: "credential", id: "new", label: "New", method: "oauth" } as unknown as { integrationID: string })
  server.credentialChanged()
  await oldOutcome
  await flush()
  expect(listModels).toHaveBeenCalledTimes(2)
  const newInventory = discover
  const fresh = (await language.doStream({ prompt: "new account" })).stream.getReader()
  const newOutcome = expect(fresh.read()).rejects.toThrow('Kiro model "claude-haiku-5.5" is not available')
  oldInventory(inventory)
  await flush()
  expect(calls).toEqual([])
  newInventory([{ modelId: "grok-4.7", name: "Grok", runtimeEfforts: [] }])
  await newOutcome
  expect(calls).toEqual([])
})

test("concurrent first model resolutions share one owned provider before startup completes", async () => {
  const server = await setupServer()
  const catalog = providerEditor()
  server.transform(catalog.editor)
  const settings = catalog.records.get("kiro")!.provider.settings!
  const [first, second, third] = await Promise.all([server.sdk(settings), server.sdk(settings), server.sdk(settings)])
  expect(first).toBe(second)
  expect(second).toBe(third)
  expect(createKiroAcp).toHaveBeenCalledOnce()
})

test("a retained model-resolution callback cannot create a provider after cleanup", async () => {
  const server = await setupServer()
  await server.cleanup()
  await expect(server.sdk({ cwd: "/project", agent: "opencode" })).rejects.toMatchObject({ name: "AbortError" })
  expect(createKiroAcp).not.toHaveBeenCalled()
})

test("a late-joining waiter retains its own deadline across a shared probe timeout", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
  const server = await setupServer()
  await vi.advanceTimersByTimeAsync(5_000)
  const { language } = await request(server)
  const reader = (await language.doStream({ prompt: "joined later" })).stream.getReader()
  const outcome = expect(reader.read()).rejects.toThrow("Kiro did not become ready within 60 seconds; this message was not sent")
  await vi.advanceTimersByTimeAsync(55_000)
  expect(calls).toEqual([])
  await vi.advanceTimersByTimeAsync(4_999)
  expect(calls).toEqual([])
  await vi.advanceTimersByTimeAsync(1)
  await outcome
  discover(inventory)
  await flush()
  expect(calls).toEqual([])
})

test.each(LOGGED_OUT_MESSAGES.flatMap((message) => ["engine", "discovery"].map((site) => ({ message, site }))))(
  "a queued $site login failure is prompt, preserves its cause and is probed again only for the next message: $message", async ({ message, site }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
    const cause = new Error(`Process exited (code=1, signal=null) while waiting for initialize\n\nkiro-cli stderr:\n${message}`)
    let rejectEngine!: (error: unknown) => void
    const start = vi.spyOn(ACPClient.prototype, "start")
    if (site === "engine") start.mockImplementation(() => new Promise((_resolve, reject) => { rejectEngine = reject }))
    const server = await setupServer()
    const { language } = await request(server)
    const reader = (await language.doStream({ prompt: "logged out" })).stream.getReader()
    const outcome = expect(reader.read()).rejects.toBe(cause)
    await flush()
    if (site === "engine") rejectEngine(cause)
    else rejectDiscovery(cause)
    await outcome
    expect(performance.now()).toBe(0)
    expect(calls).toEqual([])
    await vi.advanceTimersByTimeAsync(90_000)
    expect(start).toHaveBeenCalledTimes(1)
    if (site === "engine") expect(listModels).not.toHaveBeenCalled()
    else expect(listModels).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    const next = (await language.doStream({ prompt: "still logged out" })).stream.getReader()
    const again = new Error(message)
    const refused = expect(next.read()).rejects.toBe(again)
    await flush()
    if (site === "engine") rejectEngine(again)
    else rejectDiscovery(again)
    await refused
    expect(start).toHaveBeenCalledTimes(2)
    expect(calls).toEqual([])
  },
)
