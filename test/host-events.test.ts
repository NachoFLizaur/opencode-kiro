import type { Plugin } from "@opencode/plugin"
import { beforeEach, expect, test, vi } from "vitest"
import { listenToHostEvents } from "../src/server/host-events"
import { flush, setupServer } from "./helpers/server-harness"

const sdk = vi.hoisted(() => ({ cancelTurn: vi.fn(), listModels: vi.fn(async () => []) }))
vi.mock("kiro-acp-ai-provider", () => ({
  createKiroAcp: () => ({ cancelTurn: sdk.cancelTurn, shutdown: async () => {} }),
  listModels: sdk.listModels,
}))

const RETRY = 1_000
const stopped = { type: "session.execution.interrupted", data: { sessionID: "parent", reason: "user" } }
const unrelated = { type: "session.deleted", data: { sessionID: "other" } }

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  vi.spyOn(console, "error").mockImplementation(() => {})
  sdk.cancelTurn.mockClear()
  sdk.listModels.mockClear()
})

async function reconnect(server: Awaited<ReturnType<typeof setupServer>>, failure?: Error) {
  for (const stream of server.streams.splice(0)) stream.end(failure)
  await flush()
  await vi.advanceTimersByTimeAsync(RETRY)
  await flush()
}

test.each([
  ["fails", new Error("event transport unavailable")],
  ["ends", undefined],
])("interrupts and credential changes still arrive after the stream %s", async (_name, failure) => {
  const server = await setupServer({ discover: false })
  await server.sdk({})
  await reconnect(server, failure)
  expect(server.streams).toHaveLength(2)

  server.push(stopped)
  await flush()
  expect(sdk.cancelTurn).toHaveBeenCalledExactlyOnceWith({ sessionId: "parent" })
  expect(sdk.listModels).not.toHaveBeenCalled()
  server.credentialChanged()
  await flush()
  expect(sdk.listModels).toHaveBeenCalledOnce()
})

test("a credential change missed while disconnected is picked up once", async () => {
  const server = await setupServer()
  await reconnect(server)
  sdk.listModels.mockClear()
  server.push(unrelated)
  await flush()
  expect(sdk.listModels).toHaveBeenCalledOnce()
  server.push(unrelated)
  await flush()
  expect(sdk.listModels).toHaveBeenCalledOnce()
})

function listen(subscribe: () => AsyncIterable<unknown>, handle = vi.fn()) {
  const context = { event: { subscribe } } as unknown as Plugin.Context
  return { handle, stop: listenToHostEvents(context, "test", handle) }
}

test("retries back off to 30 seconds with one log line until an event arrives", async () => {
  const waits: number[] = []
  let healthy = false
  let last = 0
  const subscribe = vi.fn(async function* () {
    if (healthy) yield unrelated
    throw new Error("event transport unavailable")
  })
  const { handle, stop } = listen(subscribe)
  let elapsed = 0
  const tick = async (rounds: number) => {
    for (const target = subscribe.mock.calls.length + rounds; subscribe.mock.calls.length < target;) {
      const before = subscribe.mock.calls.length
      await vi.advanceTimersByTimeAsync(500)
      elapsed += 500
      if (subscribe.mock.calls.length > before) { waits.push(elapsed - last); last = elapsed }
    }
  }
  await tick(7)
  expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000])
  expect(console.error).toHaveBeenCalledOnce()

  healthy = true
  await tick(2)
  expect(waits.slice(-2)).toEqual([30_000, 1_000])
  expect(handle).toHaveBeenCalledWith(unrelated, true)
  expect(console.error).toHaveBeenCalledTimes(3)
  await stop()
})

test("disposal stops a pending retry", async () => {
  const subscribe = vi.fn(async function* () {})
  const { stop } = listen(subscribe)
  await flush()
  expect(vi.getTimerCount()).toBe(1)
  await stop()
  expect(vi.getTimerCount()).toBe(0)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(subscribe).toHaveBeenCalledOnce()
})

test("a failing close is reported after the pending read has ended", async () => {
  const failure = new Error("stream closed")
  let finish!: (result: IteratorResult<unknown>) => void
  const next = () => new Promise<IteratorResult<unknown>>((resolve) => { finish = resolve })
  const { handle, stop } = listen(() => ({
    [Symbol.asyncIterator]: () => ({ next, return: async () => { throw failure } }),
  }))
  const stopping = stop()
  await flush()
  expect(console.error).not.toHaveBeenCalled()
  finish({ done: false, value: unrelated })
  await expect(stopping).resolves.toBeUndefined()
  expect(console.error).toHaveBeenCalledExactlyOnceWith("[opencode-kiro] closing the test event stream failed", failure)
  expect(handle).not.toHaveBeenCalled()
})
