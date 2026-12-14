import type { Plugin } from "@opencode/plugin"
import { afterEach, expect, test, vi } from "vitest"
import { ENGINE_RPC } from "../src/engine-rpc"
import { createEngineReporter, type EngineStatus } from "../src/server/engine"
import { createEngineWatcher } from "../src/tui/engine"

afterEach(() => vi.restoreAllMocks())
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }
const status: EngineStatus = { engine: "v3", selection: "default", ready: true }

test("read-only RPC and engine events do not read or reload provider/integration domains", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  let query!: () => Promise<unknown>
  const emit = vi.fn(async () => {})
  const dispose = vi.fn(async () => {})
  const register = vi.fn(async (_definition: unknown, handlers: { status(): Promise<unknown> }) => {
    query = handlers.status
    return { dispose, events: { emit } }
  })
  const context = new Proxy({ rpc: { register } }, {
    get(target, key) {
      if (key === "integration" || key === "provider" || key === "model") throw new Error("routing domain read")
      return Reflect.get(target, key)
    },
  }) as unknown as Plugin.Context
  const reporter = createEngineReporter(context)
  const cleanup = await reporter.register()
  expect(await query()).toBeNull()
  reporter.report(status)
  reporter.report({ ...status })
  await flush()
  expect(await query()).toEqual(status)
  expect(emit).toHaveBeenCalledExactlyOnceWith("changed", status)
  expect(register).toHaveBeenCalledExactlyOnceWith(ENGINE_RPC, { status: expect.any(Function) })
  reporter.dispose()
  reporter.report({ engine: "v2", selection: "explicit", ready: true })
  await cleanup()
  expect(dispose).toHaveBeenCalledOnce()
  expect(emit).toHaveBeenCalledOnce()
})

test("an unavailable RPC registration or a rejected notice cannot break engine reporting", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  const reporter = createEngineReporter({ rpc: { register: async () => { throw new Error("unavailable") } } } as unknown as Plugin.Context)
  const cleanup = await reporter.register()
  expect(() => reporter.report(status)).not.toThrow()
  expect(reporter.read()).toEqual(status)
  await cleanup()
  const broken = createEngineReporter({ rpc: { register: async () => ({
    dispose: async () => {}, events: { emit: async () => { throw new Error("disconnected") } },
  }) } } as unknown as Plugin.Context)
  const dispose = await broken.register()
  expect(() => broken.report(status)).not.toThrow()
  await flush()
  await dispose()
})

test("a changed notice wins over an older in-flight status query", async () => {
  let query!: (value: unknown) => void
  let changed!: (event: { data: unknown; location?: { directory: string } }) => void
  let signal!: AbortSignal
  const show = vi.fn()
  const unsubscribe = vi.fn()
  const watcher = createEngineWatcher({ data: { location: { default: () => ({ directory: "/project" }) } },
    ui: { toast: { show } }, client: { rpc: () => ({
      status: (_input, options) => { signal = options.signal; return new Promise((resolve) => { query = resolve }) },
      events: { on: (_name, handler) => { changed = handler; return unsubscribe } },
    }) } })
  const fallback = { engine: "v2", selection: "default", ready: true, fallbackReason: "unsupported flag" }
  changed({ data: fallback, location: { directory: "/project" } })
  query(status)
  await flush()
  expect(show).toHaveBeenCalledExactlyOnceWith({ title: "Kiro", variant: "warning", duration: 10_000,
    message: "Engine v2 (default); fallback: unsupported flag" })
  watcher.dispose()
  expect(signal.aborted).toBe(true)
  expect(unsubscribe).toHaveBeenCalledOnce()
})

test("a rejected engine notice never escapes as an unhandled rejection", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  const unhandled: unknown[] = []
  const rejected = (error: unknown) => { unhandled.push(error) }
  const emit = vi.fn(async () => { throw new Error("notice delivery failed") })
  const reporter = createEngineReporter({ rpc: { register: async () => ({
    dispose: async () => {}, events: { emit },
  }) } } as unknown as Plugin.Context)
  const cleanup = await reporter.register()
  process.on("unhandledRejection", rejected)
  try {
    reporter.report(status)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(emit).toHaveBeenCalledExactlyOnceWith("changed", status)
    expect(unhandled).toEqual([])
  } finally {
    process.off("unhandledRejection", rejected)
    reporter.dispose()
    await cleanup()
  }
})

test("a registration completed after disposal cannot publish or revive the reporter", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {})
  const emit = vi.fn(async () => {})
  const dispose = vi.fn(async () => {})
  let registered!: (value: { dispose: typeof dispose; events: { emit: typeof emit } }) => void
  const registration = new Promise((resolve) => { registered = resolve })
  const reporter = createEngineReporter({ rpc: { register: () => registration } } as unknown as Plugin.Context)
  const pending = reporter.register()
  reporter.dispose()
  registered({ dispose, events: { emit } })
  const cleanup = await pending
  reporter.report(status)
  await flush()
  expect(emit).not.toHaveBeenCalled()
  expect(log).not.toHaveBeenCalled()
  expect(reporter.read()).toBeUndefined()
  await cleanup()
  expect(dispose).toHaveBeenCalledOnce()
})
