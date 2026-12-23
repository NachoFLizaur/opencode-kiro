import type { Plugin } from "@opencode/plugin"
import type { KiroACPProvider } from "kiro-acp-ai-provider"
import { afterEach, describe, expect, test, vi } from "vitest"
import { createAisdkResources } from "../src/server/aisdk"
import { registerInterruptCancellation } from "../src/server/interrupt"

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

function interrupted(sessionID = "ses_parent", reason = "user") {
  return {
    id: "evt_interrupt",
    created: 0,
    type: "session.execution.interrupted",
    durable: { aggregateID: sessionID, seq: 1, version: 1 },
    data: { sessionID, reason },
  }
}

function resourcesWith(...sdks: object[]) {
  const resources = createAisdkResources()
  for (const sdk of sdks) resources.ownedSdks.add(sdk as KiroACPProvider)
  return resources
}

function finiteSubscription(events: unknown[]) {
  const drained = deferred()
  const subscribe = vi.fn(({ signal }: { signal: AbortSignal }) => ({
    async *[Symbol.asyncIterator]() {
      yield* events
      drained.resolve()
      await new Promise((resolve) => signal.addEventListener("abort", resolve))
    },
  }))
  return {
    context: { event: { subscribe } } as unknown as Plugin.Context,
    subscribe,
    drained: drained.promise,
  }
}

afterEach(() => vi.restoreAllMocks())

describe("interrupt cancellation", () => {
  test.each(["ses_parent", "ses_child"])("passes the exact user-interrupted session ID %s", async (sessionID) => {
    const cancelTurn = vi.fn(() => true)
    const h = finiteSubscription([interrupted(sessionID)])
    const cleanup = registerInterruptCancellation(h.context, resourcesWith({ cancelTurn }))
    await h.drained
    await cleanup()

    expect(cancelTurn).toHaveBeenCalledExactlyOnceWith({ sessionId: sessionID })
    expect(h.subscribe).toHaveBeenCalledExactlyOnceWith({ signal: expect.any(AbortSignal) })
    expect(h.subscribe.mock.calls[0][0].signal.aborted).toBe(true)
  })

  test.each(["shutdown", "superseded", "inactivity", "compaction"])("ignores interruption reason %s", async (reason) => {
    const cancelTurn = vi.fn()
    const h = finiteSubscription([interrupted("ses_parent", reason)])
    const cleanup = registerInterruptCancellation(h.context, resourcesWith({ cancelTurn }))
    await h.drained
    await cleanup()

    expect(cancelTurn).not.toHaveBeenCalled()
  })

  test.each([
    "session.execution.started",
    "session.execution.succeeded",
    "session.execution.failed",
    "session.forked",
    "session.compaction.started",
    "session.compaction.delta",
    "session.compaction.ended",
    "session.compaction.failed",
    "credential.updated",
  ])("ignores event type %s even with user-reason data", async (type) => {
    const cancelTurn = vi.fn()
    const h = finiteSubscription([{ ...interrupted(), type }])
    const cleanup = registerInterruptCancellation(h.context, resourcesWith({ cancelTurn }))
    await h.drained
    await cleanup()

    expect(cancelTurn).not.toHaveBeenCalled()
  })

  test("ignores SDKs without a callable cancelTurn", async () => {
    const languageModel = vi.fn()
    const shutdown = vi.fn()
    const cancelTurn = vi.fn()
    const h = finiteSubscription([interrupted()])
    const cleanup = registerInterruptCancellation(h.context, resourcesWith(
      { languageModel, shutdown },
      { cancelTurn: null },
      { cancelTurn: true },
      { cancelTurn },
    ))
    await h.drained
    await expect(cleanup()).resolves.toBeUndefined()

    expect(languageModel).not.toHaveBeenCalled()
    expect(shutdown).not.toHaveBeenCalled()
    expect(cancelTurn).toHaveBeenCalledExactlyOnceWith({ sessionId: "ses_parent" })
  })

  test("checks providers and their methods again for each event", async () => {
    const cancelTurn = vi.fn()
    const sdk: { cancelTurn?: typeof cancelTurn } = {}
    const resources = resourcesWith(sdk)
    const subscribe = () => ({
      async *[Symbol.asyncIterator]() {
        yield interrupted("ses_first")
        sdk.cancelTurn = cancelTurn
        yield interrupted("ses_second")
        delete sdk.cancelTurn
        resources.ownedSdks.add({ cancelTurn } as unknown as KiroACPProvider)
        yield interrupted("ses_third")
      },
    })
    const h = finiteSubscription([])
    h.context.event.subscribe = subscribe as Plugin.Context["event"]["subscribe"]
    const cleanup = registerInterruptCancellation(h.context, resources)
    await vi.waitFor(() => expect(cancelTurn).toHaveBeenCalledTimes(2))
    await cleanup()

    expect(cancelTurn.mock.calls).toEqual([
      [{ sessionId: "ses_second" }],
      [{ sessionId: "ses_third" }],
    ])
  })

  test("isolates a throwing provider and preserves the method receiver", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const failure = new Error("provider unavailable")
    const first = { cancelTurn: vi.fn(() => { throw failure }) }
    const last = { cancelTurn: vi.fn(function (this: unknown) { return this === last }) }
    const h = finiteSubscription([interrupted("ses_child"), interrupted("ses_next")])
    const cleanup = registerInterruptCancellation(h.context, resourcesWith(first, last))
    await h.drained
    await cleanup()

    expect(first.cancelTurn).toHaveBeenCalledTimes(2)
    expect(last.cancelTurn).toHaveBeenCalledTimes(2)
    expect(last.cancelTurn).toHaveReturnedWith(true)
    expect(error).toHaveBeenCalledTimes(2)
    expect(error).toHaveBeenCalledWith("[opencode-kiro] turn cancellation failed", failure)
  })

  test("cleanup aborts, returns the iterator and awaits its pending read", async () => {
    const read = deferred()
    const finish = deferred()
    const cancelTurn = vi.fn()
    const next = vi.fn(async () => {
      await read.promise
      await finish.promise
      return { done: false, value: interrupted() }
    })
    const returned = vi.fn(async () => ({ done: true as const, value: undefined }))
    const subscribe = vi.fn(({ signal }: { signal: AbortSignal }) => {
      signal.addEventListener("abort", read.resolve, { once: true })
      return { [Symbol.asyncIterator]: () => ({ next, return: returned }) }
    })
    const context = { event: { subscribe } } as unknown as Plugin.Context
    const cleanup = registerInterruptCancellation(context, resourcesWith({ cancelTurn }))
    let settled = false
    const cleaning = cleanup().then(() => { settled = true })
    await read.promise
    expect(subscribe.mock.calls[0][0].signal.aborted).toBe(true)
    expect(returned).toHaveBeenCalledOnce()
    expect(settled).toBe(false)

    finish.resolve()
    await cleaning
    expect(settled).toBe(true)
    expect(cancelTurn).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledOnce()
  })

  test("cleanup never rejects when closing the iterator fails", async () => {
    const aborted = deferred()
    const returned = vi.fn(async () => { throw new Error("stream closed") })
    const subscribe = ({ signal }: { signal: AbortSignal }) => {
      signal.addEventListener("abort", aborted.resolve, { once: true })
      return {
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            await aborted.promise
            throw new Error("subscription aborted")
          },
          return: returned,
        }),
      }
    }
    const context = { event: { subscribe } } as unknown as Plugin.Context
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const cleanup = registerInterruptCancellation(context, resourcesWith())

    await expect(cleanup()).resolves.toBeUndefined()
    expect(returned).toHaveBeenCalledOnce()
    expect(error).toHaveBeenCalledExactlyOnceWith(
      "[opencode-kiro] closing the interrupt event stream failed", expect.any(Error),
    )
  })

  test("a subscription failure is logged without rejecting cleanup", async () => {
    const failure = new Error("event transport unavailable")
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const returned = vi.fn(async () => ({ done: true as const, value: undefined }))
    const subscribe = () => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => { throw failure },
        return: returned,
      }),
    })
    const context = { event: { subscribe } } as unknown as Plugin.Context
    const cleanup = registerInterruptCancellation(context, resourcesWith())
    await vi.waitFor(() => expect(error).toHaveBeenCalledOnce())
    await expect(cleanup()).resolves.toBeUndefined()

    expect(error).toHaveBeenCalledWith("[opencode-kiro] interrupt event stream lost; reconnecting", failure)
    expect(returned).toHaveBeenCalledOnce()
  })
})
