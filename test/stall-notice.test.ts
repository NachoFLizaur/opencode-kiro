import type { Plugin } from "@opencode/plugin"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { createStallReporter } from "../src/server/stall"
import { STALL_RPC } from "../src/stall-rpc"

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }) })
const reporters: Array<{ dispose(): void }> = []
afterEach(() => {
  for (const reporter of reporters.splice(0)) reporter.dispose()
  vi.useRealTimers()
})

const flush = () => vi.advanceTimersByTimeAsync(0)
const start = (id: string, sessionId: string | undefined = "ses_a", notice = `notice ${id}`) =>
  ({ id, sessionId, state: "start", notice, since: 0 }) as const
const listed = (id: string, sessionID = "ses_a", notice = `notice ${id}`) => ({ id, sessionID, notice })

/** A registered reporter plus everything it published and the calls a TUI can make. */
async function setup(
  emit: (list: unknown[]) => Promise<void> = async () => {},
  { directory = "/project", create = createStallReporter } = {},
) {
  const published: unknown[][] = []
  const log: string[] = []
  let handlers!: { status(input: object): Promise<unknown>; shown(input: { id: string }): Promise<unknown> }
  const register = vi.fn(async (_definition: unknown, given: typeof handlers) => {
    handlers = given
    return {
      dispose: async () => { log.push("disposed") },
      events: { emit: (_name: "changed", data: { stalls: unknown[] }) => {
        published.push(data.stalls)
        log.push(`published ${data.stalls.length}`)
        return emit(data.stalls)
      } },
    }
  })
  const reporter = create({ rpc: { register } } as unknown as Plugin.Context, () => directory)
  reporters.push(reporter)
  const unregister = await reporter.register()
  expect(register).toHaveBeenCalledExactlyOnceWith(STALL_RPC, { status: expect.any(Function), shown: expect.any(Function) })
  return {
    log, published, reporter, unregister,
    shown: (id: string) => handlers.shown({ id }),
    status: () => handlers.status({}),
  }
}

/** The answer to a start, or "pending" while the SDK still waits. */
async function answerOf(answer: unknown) {
  let settled: unknown = "pending"
  void Promise.resolve(answer).then((value) => { settled = value })
  await flush()
  return settled
}

test("a start is published and answered true as soon as a TUI shows it", async () => {
  const host = await setup()
  const answer = host.reporter.report(start("1"))
  expect(await answerOf(answer)).toBe("pending")
  expect(host.published).toEqual([[listed("1")]])
  expect(await host.shown("1")).toEqual({})
  expect(await answerOf(answer)).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})

test("a start no TUI shows is answered false after one second and stays listed", async () => {
  const host = await setup()
  const answer = host.reporter.report(start("1"))
  await vi.advanceTimersByTimeAsync(999)
  expect(await answerOf(answer)).toBe("pending")
  await vi.advanceTimersByTimeAsync(1)
  expect(await answerOf(answer)).toBe(false)
  expect(await host.status()).toEqual({ stalls: [listed("1")] })
  expect(host.published).toEqual([[listed("1")]])
  await expect(host.shown("1")).resolves.toEqual({})
})

test("a stall that ends while waiting is answered false at once", async () => {
  const host = await setup()
  const answer = host.reporter.report(start("1"))
  await flush()
  host.reporter.report({ id: "1", sessionId: "ses_a", state: "end" })
  expect(await answerOf(answer)).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
  expect(host.published).toEqual([[listed("1")], []])
})

test("a start without a session id is refused and not listed", async () => {
  const host = await setup()
  expect(host.reporter.report({ id: "1", state: "start", notice: "notice", since: 0 })).toBe(false)
  host.reporter.report({ id: "1", state: "change", notice: "changed", since: 0 })
  host.reporter.report({ id: "1", state: "end" })
  await flush()
  expect(host.published).toEqual([])
  expect(await host.status()).toEqual({ stalls: [] })
})

test.each([
  ["no RPC", {}],
  ["a failing registration", { rpc: { register: async () => { throw new Error("unavailable") } } }],
])("a host with %s answers every start with false", async (_name, context) => {
  const reporter = createStallReporter(context as unknown as Plugin.Context, () => "/project")
  const unregister = await reporter.register()
  expect(reporter.report(start("1"))).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
  reporter.dispose()
  await unregister()
})

test("changes and ends are published as full lists across sessions", async () => {
  const host = await setup()
  void host.reporter.report(start("1", "ses_a"))
  await flush()
  void host.reporter.report(start("2", "ses_b"))
  await flush()
  host.reporter.report({ id: "1", sessionId: "ses_a", state: "change", notice: "worse", since: 0 })
  await flush()
  expect(await host.status()).toEqual({ stalls: [listed("1", "ses_a", "worse"), listed("2", "ses_b")] })
  host.reporter.report({ id: "1", sessionId: "ses_a", state: "end" })
  await flush()
  expect(host.published).toEqual([
    [listed("1", "ses_a")],
    [listed("1", "ses_a"), listed("2", "ses_b")],
    [listed("1", "ses_a", "worse"), listed("2", "ses_b")],
    [listed("2", "ses_b")],
  ])
  expect(host.reporter.report({ id: "gone", state: "change", notice: "late", since: 0 })).toBe(false)
  await host.shown("gone")
  await flush()
  expect(host.published).toHaveLength(4)
})

test("a publication waits for the one before it, also when that one fails", async () => {
  const steps: Array<{ resolve(): void; reject(error: Error): void }> = []
  const host = await setup(() => new Promise<void>((resolve, reject) => { steps.push({ resolve, reject }) }))
  void host.reporter.report(start("1"))
  await flush()
  host.reporter.report({ id: "1", state: "change", notice: "worse", since: 0 })
  await flush()
  expect(host.published).toEqual([[listed("1")]])
  steps[0]!.reject(new Error("disconnected"))
  await flush()
  expect(host.published).toEqual([[listed("1")], [listed("1", "ses_a", "worse")]])
  host.reporter.report({ id: "1", state: "end" })
  steps[1]!.resolve()
  await flush()
  expect(host.published.at(-1)).toEqual([])
})

test("a rejected publication never escapes and the start is still answered", async () => {
  const unhandled = vi.fn()
  process.on("unhandledRejection", unhandled)
  try {
    const host = await setup(async () => { throw new Error("disconnected") })
    const answer = host.reporter.report(start("1"))
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(host.published).toHaveLength(1)
    await host.shown("1")
    expect(await answerOf(answer)).toBe(true)
    expect(unhandled).not.toHaveBeenCalled()
  } finally {
    process.off("unhandledRejection", unhandled)
  }
})

test("disposal settles waiting starts and publishes an empty list before the registration ends", async () => {
  const host = await setup()
  const answers = [host.reporter.report(start("1"))]
  await flush()
  answers.push(host.reporter.report(start("2", "ses_b")))
  await flush()
  host.reporter.dispose()
  const unregistered = host.unregister()
  expect(await Promise.all(answers)).toEqual([false, false])
  await unregistered
  expect(host.log).toEqual(["published 1", "published 2", "published 0", "disposed"])
  expect(vi.getTimerCount()).toBe(0)
  expect(host.reporter.report(start("3"))).toBe(false)
  host.reporter.dispose()
  await flush()
  expect(host.log).toHaveLength(4)
})

test("a publication that never settles cannot keep the registration alive", async () => {
  const host = await setup(() => new Promise(() => {}))
  void host.reporter.report(start("1"))
  await flush()
  host.reporter.dispose()
  const unregistered = host.unregister()
  await vi.advanceTimersByTimeAsync(2_000)
  await unregistered
  expect(host.log.at(-1)).toBe("disposed")
})

test("a registration completed after disposal takes no stalls", async () => {
  const emit = vi.fn(async () => {})
  const dispose = vi.fn(async () => {})
  let registered!: (value: unknown) => void
  const registration = new Promise((resolve) => { registered = resolve })
  const reporter = createStallReporter({ rpc: { register: () => registration } } as unknown as Plugin.Context, () => "/project")
  const pending = reporter.register()
  reporter.dispose()
  registered({ dispose, events: { emit } })
  const unregister = await pending
  expect(reporter.report(start("1"))).toBe(false)
  await unregister()
  expect(emit).not.toHaveBeenCalled()
  expect(dispose).toHaveBeenCalledOnce()
})

// OpenCode imports a local plugin again on a reload and reuses the module of an installed package.
test.each(["imported again", "reused"])("after a configuration reload both instances speak for the directory (module %s)", async (module) => {
  const old = await setup()
  const confirmed = old.reporter.report(start("1"))
  await old.shown("1")
  expect(await confirmed).toBe(true)
  if (module === "imported again") vi.resetModules()
  const { createStallReporter: create } = await import("../src/server/stall")
  const next = await setup(undefined, { create })
  expect(await next.status()).toEqual({ stalls: [listed("1")] })

  const waiting = old.reporter.report(start("2", "ses_b"))
  await next.shown("2")
  expect(await answerOf(waiting)).toBe(true)
  void next.reporter.report(start("3", "ses_c"))
  await flush()
  const all = [listed("1"), listed("2", "ses_b"), listed("3", "ses_c")]
  expect(next.published.at(-1)).toEqual(all)
  old.reporter.report({ id: "2", state: "change", notice: "worse", since: 0 })
  await flush()
  expect(old.published.at(-1)).toEqual([all[0], listed("2", "ses_b", "worse"), all[2]])

  old.reporter.dispose()
  await flush()
  expect(old.published.at(-1)).toEqual([all[2]])
  expect(await next.status()).toEqual({ stalls: [all[2]] })
  next.reporter.dispose()
  await flush()
  expect(next.published.at(-1)).toEqual([])
  expect(await next.status()).toEqual({ stalls: [] })
})

test("a delayed publication carries what the other instance has added since", async () => {
  const releases: Array<() => void> = []
  const old = await setup(() => new Promise<void>((resolve) => { releases.push(resolve) }))
  const next = await setup()
  void old.reporter.report(start("1"))
  await flush()
  old.reporter.report({ id: "1", state: "change", notice: "worse", since: 0 })
  void next.reporter.report(start("2", "ses_b"))
  await flush()
  releases[0]!()
  await flush()
  expect(old.published.at(-1)).toEqual([listed("1", "ses_a", "worse"), listed("2", "ses_b")])
})

test("directories stay separate", async () => {
  const here = await setup()
  const there = await setup(undefined, { directory: "/other" })
  void here.reporter.report(start("1"))
  void there.reporter.report(start("2", "ses_b"))
  await flush()
  expect(here.published).toEqual([[listed("1")]])
  expect(there.published).toEqual([[listed("2", "ses_b")]])
  here.reporter.dispose()
  expect(await here.status()).toEqual({ stalls: [] })
  expect(await there.status()).toEqual({ stalls: [listed("2", "ses_b")] })
})
