import type { Plugin } from "@opencode/plugin"
import type { KiroACPProvider } from "kiro-acp-ai-provider"
import { afterEach, expect, test, vi } from "vitest"
import { createKiroAcp, listModels } from "kiro-acp-ai-provider"
import { createAisdkResources } from "../src/server/aisdk"
import { registerToolCancellation } from "../src/server/tool-cancellation"
import { flush, setupServer } from "./helpers/server-harness"

vi.mock("kiro-acp-ai-provider", () => ({ createKiroAcp: vi.fn(), listModels: vi.fn() }))
afterEach(() => vi.restoreAllMocks())

async function harness(interrupt = vi.fn(async (_input: { sessionID: string }) => ({ interrupted: true }))) {
  vi.spyOn(console, "error").mockImplementation(() => {})
  const hooks = new Map<string, (event: { id: string; sessionID: string }) => Promise<void>>()
  const dispose = vi.fn(async () => {})
  const resources = createAisdkResources()
  const cleanup = await registerToolCancellation({ session: { interrupt }, tool: {
    hook: async (name: string, callback: (event: { id: string; sessionID: string }) => Promise<void>) => {
      hooks.set(name, callback); return { dispose }
    },
  } } as unknown as Plugin.Context, resources)
  return { resources, hooks, cleanup, interrupt, dispose }
}

test.each(["parent", "child"])("interrupts the exact %s session owning a cancelled running call", async (sessionID) => {
  const h = await harness()
  await h.hooks.get("execute.before")!({ id: "call-a", sessionID })
  await h.hooks.get("execute.before")!({ id: "call-b", sessionID: "other" })
  h.resources.toolCancelled!("call-a")
  await Promise.resolve()
  expect(h.interrupt).toHaveBeenCalledExactlyOnceWith({ sessionID })
  await h.cleanup()
  expect(h.resources.toolCancelled).toBeUndefined()
  expect(h.dispose).toHaveBeenCalledTimes(2)
})

test("a completed call or unknown id cannot interrupt an unrelated running session", async () => {
  const h = await harness()
  await h.hooks.get("execute.before")!({ id: "call-a", sessionID: "parent" })
  await h.hooks.get("execute.after")!({ id: "call-a", sessionID: "parent" })
  await h.hooks.get("execute.before")!({ id: "call-b", sessionID: "other" })
  h.resources.toolCancelled!("call-a")
  h.resources.toolCancelled!("unknown")
  await flush()
  expect(h.interrupt).not.toHaveBeenCalled()
  h.resources.toolCancelled!("call-b")
  await flush()
  expect(h.interrupt).toHaveBeenCalledExactlyOnceWith({ sessionID: "other" })
  await h.cleanup()
})

test("a cancellation before host dispatch refuses execution rather than starting the tool", async () => {
  const h = await harness()
  h.resources.toolCancelled!("call-a")
  await expect(h.hooks.get("execute.before")!({ id: "call-a", sessionID: "parent" })).rejects.toThrow("cancelled this tool call")
  expect(h.interrupt).not.toHaveBeenCalled()
  await h.cleanup()
})

test("interrupt failures are logged without unhandled rejections", async () => {
  const h = await harness(vi.fn(async () => { throw new Error("host unavailable") }))
  await h.hooks.get("execute.before")!({ id: "call-a", sessionID: "parent" })
  h.resources.toolCancelled!("call-a")
  for (let i = 0; i < 5; i++) await Promise.resolve()
  expect(console.error).toHaveBeenCalledWith("[opencode-kiro] host tool cancellation failed", expect.any(Error))
  await h.cleanup()
})

test("subscribes once per owned provider and unsubscribes on cleanup", async () => {
  const unsubscribe = vi.fn()
  const subscribe = vi.fn(() => unsubscribe)
  vi.mocked(createKiroAcp).mockReset().mockReturnValue({ onToolCallCancelled: subscribe, shutdown: vi.fn(async () => {}) } as unknown as KiroACPProvider)
  vi.mocked(listModels).mockResolvedValue([])
  const server = await setupServer({ discover: false })
  await server.sdk({})
  await server.sdk({})
  expect(subscribe).toHaveBeenCalledOnce()
  await server.cleanup()
  expect(unsubscribe).toHaveBeenCalledOnce()
})

test("parallel cancellations issue one interrupt while the session interrupt is pending", async () => {
  let complete!: (value: { interrupted: boolean }) => void
  const h = await harness(vi.fn(() => new Promise((resolve) => { complete = resolve })))
  for (const id of ["call-a", "call-b"]) await h.hooks.get("execute.before")!({ id, sessionID: "parent" })
  h.resources.toolCancelled!("call-a")
  h.resources.toolCancelled!("call-b")
  await Promise.resolve()
  expect(h.interrupt).toHaveBeenCalledExactlyOnceWith({ sessionID: "parent" })
  complete({ interrupted: true })
  await h.cleanup()
})

test("a retired call cannot interrupt a later execution when cancellation is repeated", async () => {
  const h = await harness()
  await h.hooks.get("execute.before")!({ id: "call-a", sessionID: "parent" })
  h.resources.toolCancelled!("call-a")
  for (let i = 0; i < 10; i++) await Promise.resolve()
  h.resources.toolCancelled!("call-a")
  for (let i = 0; i < 10; i++) await Promise.resolve()
  expect(h.interrupt).toHaveBeenCalledOnce()
  await h.cleanup()
})

test("early cancellation retains exactly the newest 1024 call ids", async () => {
  const h = await harness()
  for (let i = 0; i <= 1024; i++) h.resources.toolCancelled!(`early-${i}`)
  await expect(h.hooks.get("execute.before")!({ id: "early-0", sessionID: "parent" })).resolves.toBeUndefined()
  await expect(h.hooks.get("execute.before")!({ id: "early-1", sessionID: "parent" })).rejects.toThrow("cancelled")
  await expect(h.hooks.get("execute.before")!({ id: "early-1024", sessionID: "parent" })).rejects.toThrow("cancelled")
  await h.cleanup()
})

test("cleanup suppresses an interrupt queued before disposal", async () => {
  const h = await harness()
  await h.hooks.get("execute.before")!({ id: "call-a", sessionID: "parent" })
  h.resources.toolCancelled!("call-a")
  await h.cleanup()
  expect(h.interrupt).not.toHaveBeenCalled()
})

/** SDK double that reports `calls` as cancelled while a cancellation is still on the stack. */
async function cancellingServer(calls: string[]) {
  vi.spyOn(console, "error").mockImplementation(() => {})
  let listener: ((callId: string) => void) | undefined
  const report = (ids = calls) => { for (const id of ids) listener?.(id) }
  const cancelTurn = vi.fn(() => report())
  vi.mocked(createKiroAcp).mockReset().mockReturnValue({
    onToolCallCancelled: (next: typeof listener) => { listener = next; return () => { listener = undefined } },
    cancelTurn,
    languageModel: () => ({
      async doStream({ abortSignal }: { abortSignal: AbortSignal }) {
        abortSignal.addEventListener("abort", () => report())
        return { stream: new ReadableStream({ cancel: () => report() }) }
      },
      doGenerate: async () => ({ content: [] }),
    }),
    shutdown: async () => {},
  } as unknown as KiroACPProvider)
  const server = await setupServer({ discover: false })
  const language = await server.language(await server.sdk({}), undefined) as {
    doStream(options: object): Promise<{ stream: ReadableStream }>
    doGenerate(options: object): Promise<unknown>
  }
  const request = (sessionID: string, tools: unknown[]) => ({ tools, headers: { "x-opencode-session-id": sessionID } })
  const generate = (sessionID: string, tools: unknown[] = [{}]) => language.doGenerate(request(sessionID, tools))
  async function send(sessionID: string, tools: unknown[] = [{}]) {
    const reader = (await language.doStream(request(sessionID, tools))).stream.getReader()
    void reader.read().catch(() => {})
    await flush()
    return reader
  }
  return { server, send, generate, cancelTurn, report }
}

test("a cancellation reported by the SDK interrupts the session that owns the call", async () => {
  const h = await cancellingServer([])
  await h.server.startTool("call-a", "parent")
  await h.server.startTool("call-b", "other")
  h.report(["call-a"])
  await flush()
  expect(h.server.interrupt).toHaveBeenCalledExactlyOnceWith({ sessionID: "parent" })
})

const stopped = (sessionID: string) =>
  ({ type: "session.execution.interrupted", created: Date.now(), data: { sessionID, reason: "user" } })

test("a user interrupt is not repeated by the cancellations it causes", async () => {
  const h = await cancellingServer(["completed", "running"])
  await h.server.startTool("running", "parent")
  h.server.push(stopped("parent"))
  await flush()
  expect(h.cancelTurn).toHaveBeenCalledExactlyOnceWith({ sessionId: "parent" })
  expect(h.server.interrupt).not.toHaveBeenCalled()
  expect(console.error).not.toHaveBeenCalled()
  await expect(h.server.startTool("completed", "parent")).resolves.toBeUndefined()
})

test("stopping a request without a reply yet is not repeated by the cancellations it causes", async () => {
  const h = await cancellingServer(["call-a"])
  await h.send("parent")
  h.server.push(stopped("parent"))
  await flush()
  expect(console.error).not.toHaveBeenCalled()
  expect(h.server.interrupt).not.toHaveBeenCalled()
  await expect(h.server.startTool("call-a", "parent")).resolves.toBeUndefined()
})

test("a host that stops reading a reply is not interrupted by the cancellations it causes", async () => {
  const h = await cancellingServer(["running"])
  const reader = await h.send("parent")
  await h.server.startTool("running", "parent")
  await reader.cancel()
  await flush()
  expect(h.server.interrupt).not.toHaveBeenCalled()
  h.report()
  await flush()
  expect(h.server.interrupt).toHaveBeenCalledExactlyOnceWith({ sessionID: "parent" })
})

test.each([
  ["session.tool.failed", { id: "call-a", sessionID: "parent" }],
  ["session.tool.success", { id: "call-a", sessionID: "parent" }],
  ["session.execution.failed", { sessionID: "parent" }],
  ["session.execution.succeeded", { sessionID: "parent" }],
  ["session.execution.interrupted", { sessionID: "parent", reason: "shutdown" }],
])("%s releases a call that never reached the after hook", async (type, data) => {
  const h = await cancellingServer(["call-a"])
  await h.server.startTool("call-a", "parent")
  await h.server.startTool("call-b", "other")
  h.server.push({ type, created: Date.now(), data })
  await flush()
  h.report(["call-a"])
  await flush()
  expect(h.server.interrupt).not.toHaveBeenCalled()
  h.report(["call-b"])
  await flush()
  expect(h.server.interrupt).toHaveBeenCalledExactlyOnceWith({ sessionID: "other" })
})

test("a call refused before it ran is forgotten once the host reports it failed", async () => {
  const h = await cancellingServer([])
  h.report(["call-a"])
  h.server.push({ type: "session.tool.failed", created: Date.now(), data: { id: "call-a", sessionID: "parent" } })
  await flush()
  await expect(h.server.startTool("call-a", "parent")).resolves.toBeUndefined()
})

test.each(["send", "generate"] as const)("a late interrupt spares the request and call after it (%s)", async (request) => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_000 })
  const h = await cancellingServer([])
  await h.send("parent")
  await h.server.startTool("old", "parent")
  vi.setSystemTime(2_000)
  const late = stopped("parent")
  vi.setSystemTime(3_000)
  await h[request]("parent")
  await h.server.startTool("new", "parent")
  h.server.push(late)
  await flush()
  expect(h.cancelTurn).not.toHaveBeenCalled()
  expect(console.error).toHaveBeenCalledExactlyOnceWith(
    "[opencode-kiro] late interrupt of session parent ignored; a newer request was already sent",
  )
  h.report(["old"])
  await flush()
  expect(h.server.interrupt).not.toHaveBeenCalled()
  h.report(["new"])
  await flush()
  expect(h.server.interrupt).toHaveBeenCalledExactlyOnceWith({ sessionID: "parent" })
})

test.each(["send", "generate"] as const)("a request without tools does not keep an interrupted turn open (%s)", async (request) => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_000 })
  const h = await cancellingServer([])
  await h.send("parent")
  const late = stopped("parent")
  vi.setSystemTime(2_000)
  await h[request]("parent", [])
  h.server.push(late)
  await flush()
  expect(h.cancelTurn).toHaveBeenCalledExactlyOnceWith({ sessionId: "parent" })
})

test("newer work in another session does not spare the interrupted one", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_000 })
  const h = await cancellingServer([])
  await h.send("parent")
  const late = stopped("parent")
  vi.setSystemTime(2_000)
  await h.send("other")
  h.server.push(late)
  await flush()
  expect(h.cancelTurn).toHaveBeenCalledExactlyOnceWith({ sessionId: "parent" })
})

test.each([undefined, 0])("an interrupt with creation time %s always cancels", async (created) => {
  const h = await cancellingServer([])
  await h.send("parent")
  await h.server.startTool("call-a", "parent")
  h.server.push({ ...stopped("parent"), created })
  await flush()
  expect(h.cancelTurn).toHaveBeenCalledExactlyOnceWith({ sessionId: "parent" })
  h.report(["call-a"])
  await flush()
  expect(h.server.interrupt).not.toHaveBeenCalled()
})
