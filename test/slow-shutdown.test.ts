import type { Plugin } from "@opencode/plugin"
import { createKiroAcp, type KiroACPProvider } from "kiro-acp-ai-provider"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { createAisdkResources, registerAisdkHook } from "../src/server/aisdk"
import { buildCleanup, createServerState } from "../src/server/lifecycle"
import { flush, setupServer } from "./helpers/server-harness"

const shutdowns: Array<{ resolve(): void; reject(error: unknown): void }> = []

const probe = vi.hoisted(() => ({ start: () => new Promise<void>(() => {}), stop: vi.fn(async () => {}) }))

vi.mock("kiro-acp-ai-provider", () => ({
  ACPClient: class {
    start = probe.start
    stop = probe.stop
    getEngineStatus() { return { engine: "v3", selection: "default", ready: false } }
  },
  createKiroAcp: vi.fn(), listModels: vi.fn(),
}))

beforeEach(() => {
  shutdowns.length = 0
  vi.mocked(createKiroAcp).mockReset().mockImplementation(() => ({
    shutdown: vi.fn(() => new Promise<void>((resolve, reject) => { shutdowns.push({ resolve, reject }) })),
  }) as unknown as KiroACPProvider)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function registerProviders(directories: string[], dispose = async () => {}) {
  const hooks = new Map<string, (event: object) => Promise<void>>()
  const hook = async (name: string, callback: (event: object) => Promise<void>) => {
    hooks.set(name, callback)
    return { dispose }
  }
  const options = { agent: "opencode", discover: false, mcpTimeout: 45 }
  const cleanup = await registerAisdkHook({ aisdk: { hook } } as unknown as Plugin.Context, createAisdkResources(), options)
  for (const cwd of directories) {
    await hooks.get("sdk")!({ model: {}, package: "kiro-acp-ai-provider", options: { cwd } })
  }
  return cleanup
}

function fakeTimers() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
  return vi.spyOn(console, "error").mockImplementation(() => {})
}

/** Start a cleanup and expose its result once it has one. */
function track(cleanup: void | Promise<void>) {
  const outcome: { errors?: unknown[] } = {}
  void Promise.resolve(cleanup).then(() => { outcome.errors = [] }, (error: AggregateError) => { outcome.errors = error.errors })
  return outcome
}

test("all providers shut down together, once each, and every failure is reported", async () => {
  const cleanup = await registerProviders(["/one", "/two", "/three"])
  let errors: unknown[] | undefined
  const outcome = cleanup().catch((error: AggregateError) => { errors = error.errors })
  await flush()
  expect(shutdowns).toHaveLength(3)
  const [first, third] = [new Error("first"), new Error("third")]
  shutdowns[2]!.reject(third)
  shutdowns[0]!.reject(first)
  await flush()
  expect(errors).toBeUndefined()
  shutdowns[1]!.resolve()
  await outcome
  expect(errors).toEqual([first, third])
  await cleanup()
  expect(shutdowns).toHaveLength(3)
})

test("a slow provider shutdown does not keep a starting engine probe alive", async () => {
  const server = await setupServer()
  await server.sdk({ cwd: "/project" })
  const cleanup = server.cleanup()
  await flush()
  expect(shutdowns).toHaveLength(1)
  expect(probe.stop).toHaveBeenCalledOnce()
  shutdowns[0]!.resolve()
  await cleanup
})

test("cleanup returns while a provider needs twenty seconds, and its late error is logged once", async () => {
  const log = fakeTimers()
  const unhandled = vi.fn()
  process.on("unhandledRejection", unhandled)
  try {
    const server = await setupServer({ discover: false })
    await server.sdk({ cwd: "/project" })
    const outcome = track(server.cleanup())
    await vi.advanceTimersByTimeAsync(1_999)
    await flush()
    expect(outcome.errors).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    await flush()
    expect(outcome.errors).toEqual([])
    expect(vi.getTimerCount()).toBe(0)

    await vi.advanceTimersByTimeAsync(18_000)
    expect(log).not.toHaveBeenCalled()
    const late = new Error("kiro-cli did not stop")
    shutdowns[0]!.reject(late)
    await server.cleanup()
    await flush()
    expect(shutdowns).toHaveLength(1)
    expect(log).toHaveBeenCalledExactlyOnceWith("[opencode-kiro] Kiro provider shutdown failed after cleanup had returned", late)
    expect(unhandled).not.toHaveBeenCalled()
  } finally {
    process.off("unhandledRejection", unhandled)
  }
})

test("an error that arrives in time is still reported next to a slow provider", async () => {
  const log = fakeTimers()
  const outcome = track((await registerProviders(["/slow", "/quick"]))())
  const quick = new Error("quick")
  shutdowns[1]!.reject(quick)
  await vi.advanceTimersByTimeAsync(2_000)
  await flush()
  expect(outcome.errors).toEqual([quick])
  shutdowns[0]!.resolve()
  await flush()
  expect(log).not.toHaveBeenCalled()
})

test("a hook that never unregisters delays neither the provider shutdown nor the cleanup", async () => {
  fakeTimers()
  const outcome = track((await registerProviders(["/project"], () => new Promise(() => {})))())
  await flush()
  expect(shutdowns).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(2_000)
  await flush()
  expect(outcome.errors).toEqual([])
})

test("no single cleanup step can hold the others or the result back", async () => {
  const log = fakeTimers()
  const [quick, late] = [new Error("quick"), new Error("late")]
  let fail!: (error: unknown) => void
  const state = createServerState()
  state.disposers.push(() => { throw quick }, () => new Promise<void>((_resolve, reject) => { fail = reject }))
  const outcome = track(buildCleanup(state)())
  await vi.advanceTimersByTimeAsync(2_500)
  await flush()
  expect(outcome.errors).toEqual([quick])
  fail(late)
  await flush()
  expect(log).toHaveBeenCalledExactlyOnceWith("[opencode-kiro] a cleanup step failed after cleanup had returned", late)
  expect(vi.getTimerCount()).toBe(0)
})
