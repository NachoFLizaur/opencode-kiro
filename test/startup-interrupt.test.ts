import type { Plugin } from "@opencode/plugin"
import { createKiroAcp, listModels, type KiroACPProvider, type ModelWithEfforts } from "kiro-acp-ai-provider"
import { beforeEach, expect, test, vi } from "vitest"
import { STARTUP_RPC } from "../src/startup-rpc"
import { flush, providerEditor, setupServer } from "./helpers/server-harness"

vi.mock("kiro-acp-ai-provider", () => ({
  ACPClient: class {
    async start() {}
    async stop() {}
    getEngineStatus() { return { engine: "v3", selection: "default", ready: true } }
  },
  createKiroAcp: vi.fn(), listModels: vi.fn(),
}))

const inventory: ModelWithEfforts[] = [{ modelId: "claude-haiku-5.5", name: "Haiku", runtimeEfforts: [] }]
const prompts: string[] = []
const cancelTurn = vi.fn(() => false)
let list!: (models: ModelWithEfforts[]) => void
let start: Promise<void>

beforeEach(() => {
  prompts.length = 0
  cancelTurn.mockClear()
  start = Promise.resolve()
  vi.spyOn(console, "error").mockImplementation(() => {})
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"], now: 1_000 })
  vi.mocked(listModels).mockReset().mockImplementation(() => new Promise((resolve) => { list = resolve }))
  // Like the SDK, a turn can only be cancelled once its session exists; before that only its own signal stops it.
  vi.mocked(createKiroAcp).mockReset().mockImplementation(() => ({
    cancelTurn,
    languageModel: () => ({
      async doStream({ prompt, abortSignal }: { prompt: string; abortSignal: AbortSignal }) {
        await start
        if (!abortSignal.aborted) prompts.push(prompt)
        return { stream: new ReadableStream({ start(controller) { controller.enqueue(prompt); controller.close() } }) }
      },
    }),
    shutdown: async () => {},
  }) as unknown as KiroACPProvider)
})

type Reply = { parts: string[]; error?: unknown }

async function setup(options: Record<string, unknown> = {}) {
  let waiting: unknown
  const rpc = { register: async (definition: unknown) => ({ dispose: async () => {}, events: {
    emit: async (_name: string, data: { waiting: boolean }) => { if (definition === STARTUP_RPC) waiting = data.waiting },
  } }) } as unknown as Plugin.Context["rpc"]
  const server = await setupServer(options, "/project", rpc)
  const catalog = providerEditor()
  server.transform(catalog.editor)
  const sdk = await server.sdk(catalog.records.get("kiro")!.provider.settings!)
  const language = await server.language(sdk, 1_000_000, {}, "claude-haiku-5.5") as {
    doStream(options: object): Promise<{ stream: ReadableStream<string> }>
  }
  /** OpenCode 2.6 iterates the stream and notices an interrupt only when the next part arrives. */
  function send(prompt: string, sessionID = "parent", tools: unknown[] = [{}]) {
    let stopped = false
    const reply: Reply = { parts: [] }
    async function* read() {
      const { stream } = await language.doStream({ prompt, tools, headers: { "x-opencode-session-id": sessionID } })
      for await (const part of stream) yield part
    }
    const done = (async () => {
      try { for await (const part of read()) { if (stopped) break; reply.parts.push(part) } }
      catch (error) { reply.error = error }
      return reply
    })()
    return { reply, done, stop() { stopped = true } }
  }
  /** OpenCode 2.5 cancels the stream itself. */
  async function sendAndCancel(prompt: string, sessionID = "parent") {
    const headers = { "x-opencode-session-id": sessionID }
    const reader = (await language.doStream({ prompt, tools: [{}], headers })).stream.getReader()
    const read = reader.read()
    return { read, cancel: () => reader.cancel() }
  }
  const interrupted = (sessionID = "parent", created: number | undefined = Date.now()) =>
    ({ type: "session.execution.interrupted", created, data: { sessionID, reason: "user" } })
  return { server, send, sendAndCancel, interrupted, waiting: () => waiting }
}

test("a message stopped while Kiro starts is never sent and the notice ends", async () => {
  const h = await setup()
  const first = h.send("stopped")
  await vi.advanceTimersByTimeAsync(1_000)
  expect(h.waiting()).toBe(true)
  first.stop()
  h.server.push(h.interrupted())
  await flush()
  expect(h.waiting()).toBe(false)
  expect((await first.done).error).toMatchObject({ name: "AbortError" })
  vi.setSystemTime(3_000)
  const next = h.send("next")
  await flush()
  list(inventory)
  expect((await next.done).parts).toEqual(["next"])
  await vi.advanceTimersByTimeAsync(120_000)
  expect(prompts).toEqual(["next"])
})

test("a message stopped after it reached a starting Kiro is never sent, and the next one is", async () => {
  let started!: () => void
  start = new Promise((resolve) => { started = resolve })
  const h = await setup({ discover: false })
  const first = h.send("stopped")
  await flush()
  first.stop()
  h.server.push(h.interrupted())
  await flush()
  expect(cancelTurn).toHaveBeenCalledExactlyOnceWith({ sessionId: "parent" })
  expect((await first.done).error).toMatchObject({ name: "AbortError" })
  vi.setSystemTime(3_000)
  const next = h.send("next")
  await flush()
  started()
  expect((await next.done).parts).toEqual(["next"])
  await flush()
  expect(prompts).toEqual(["next"])
  expect(h.server.interrupt).not.toHaveBeenCalled()
})

test("a late interrupt stops only messages older than itself", async () => {
  const h = await setup()
  const first = h.send("stopped")
  const other = h.send("other session", "other")
  await flush()
  vi.setSystemTime(2_000)
  const late = h.interrupted()
  vi.setSystemTime(3_000)
  const next = h.send("next")
  await flush()
  h.server.push(late)
  await flush()
  expect(first.reply.error).toMatchObject({ name: "AbortError" })
  list(inventory)
  expect([(await other.done).parts, (await next.done).parts]).toEqual([["other session"], ["next"]])
  expect(prompts).toEqual(["other session", "next"])
})

test("an interrupt that cancels no turn because newer work was sent still stops an older starting message", async () => {
  let started!: () => void
  start = new Promise((resolve) => { started = resolve })
  const h = await setup({ discover: false })
  const first = h.send("stopped")
  await flush()
  vi.setSystemTime(2_000)
  const late = h.interrupted()
  vi.setSystemTime(3_000)
  const next = h.send("next")
  await flush()
  h.server.push(late)
  await flush()
  expect(cancelTurn).not.toHaveBeenCalled()
  started()
  expect((await next.done).parts).toEqual(["next"])
  expect((await first.done).error).toMatchObject({ name: "AbortError" })
  expect(prompts).toEqual(["next"])
})

test.each([0, undefined])("an interrupt with creation time %s stops every waiting message of its session", async (created) => {
  const h = await setup()
  const replies = [h.send("one"), h.send("two")]
  await flush()
  h.server.push({ ...h.interrupted(), created })
  for (const { done } of replies) expect((await done).error).toMatchObject({ name: "AbortError" })
  list(inventory)
  await flush()
  expect(prompts).toEqual([])
})

test("a title request of the stopped session is refused too", async () => {
  const h = await setup()
  const title = h.send("title", "parent", [])
  await flush()
  h.server.push(h.interrupted())
  expect((await title.done).error).toMatchObject({ name: "AbortError" })
  list(inventory)
  await flush()
  expect(prompts).toEqual([])
})

test("a message stopped during the last account check is not sent", async () => {
  const h = await setup()
  const first = h.send("stopped")
  await flush()
  const { active } = h.server.raw.integration.connection
  let confirm!: (value: unknown) => void
  active.mockResolvedValueOnce({ integrationID: "kiro" }).mockReturnValueOnce(new Promise((resolve) => { confirm = resolve }))
  list(inventory)
  await flush()
  h.server.push(h.interrupted())
  await flush()
  confirm({ integrationID: "kiro" })
  expect((await first.done).error).toMatchObject({ name: "AbortError" })
  await flush()
  expect(prompts).toEqual([])
})

test.each(["event first", "cancel first"])("a host that also cancels the stream sees one clean end (%s)", async (order) => {
  const h = await setup()
  const { read, cancel } = await h.sendAndCancel("stopped")
  const outcome = read.then((part) => part.done ? "done" : part.value, (error: Error) => error.name)
  await flush()
  if (order === "event first") { h.server.push(h.interrupted()); await flush() }
  await cancel().catch(() => {})
  if (order === "cancel first") { h.server.push(h.interrupted()); await flush() }
  expect(await outcome).toBe(order === "event first" ? "AbortError" : "done")
  list(inventory)
  await flush()
  expect(prompts).toEqual([])
})

test("an interrupt leaves a reply that has already begun to the turn cancellation", async () => {
  let signal!: AbortSignal
  vi.mocked(createKiroAcp).mockImplementation(() => ({
    cancelTurn,
    languageModel: () => ({ async doStream({ abortSignal }: { abortSignal: AbortSignal }) {
      signal = abortSignal
      return { stream: new ReadableStream({ start(controller) { controller.enqueue("begun") } }) }
    } }),
    shutdown: async () => {},
  }) as unknown as KiroACPProvider)
  const h = await setup({ discover: false })
  const first = h.send("open")
  await flush()
  expect(first.reply.parts).toEqual(["begun"])
  h.server.push(h.interrupted())
  await flush()
  expect(cancelTurn).toHaveBeenCalledOnce()
  expect(signal.aborted).toBe(false)
})

/** The text the installed SDK ends a cancelled request with. */
async function cancelledText() {
  const sdk = await vi.importActual<typeof import("kiro-acp-ai-provider")>("kiro-acp-ai-provider")
  const model = sdk.createKiroAcp({ cwd: process.cwd(), engine: "v3" }).languageModel("model")
  const { stream } = await model.doStream({ prompt: [], abortSignal: AbortSignal.abort() })
  const { value } = await stream.getReader().read()
  return ((value as { error: Error }).error).message
}

test.each([
  { name: "the request it ended is not retried", retry: false },
  { name: "that request is still recognised just before the limit", after: 4_999, retry: false },
  { name: "a later cancellation is retried", after: 5_000, retry: true },
  { name: "a cancellation without an interrupt is retried", event: "none", retry: true },
  { name: "another session's cancellation is retried", session: "other", retry: true },
  { name: "another error is retried", message: "Service temporarily unavailable", retry: true },
  { name: "an ignored late interrupt changes nothing", event: "late", retry: true },
])("after an interrupt: $name", async ({ after = 0, event = "now", session = "parent", message, retry }) => {
  const h = await setup({ discover: false })
  const interrupt = h.interrupted()
  if (event === "late") {
    vi.setSystemTime(2_000)
    await h.send("newer").done
  }
  if (event !== "none") h.server.push(interrupt)
  await flush()
  vi.setSystemTime(Date.now() + after)
  const hooks = h.server.raw.session.hook.mock.calls as unknown as Array<[string, (input: object) => Promise<void>]>
  const input = { sessionID: session, error: { type: "provider.unknown", message: message ?? await cancelledText() },
    decision: { retry: true, delay: 2_000 } }
  await hooks.find(([name]) => name === "retry")![1](input)
  expect(input.decision.retry).toBe(retry)
})
