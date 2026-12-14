import type { Plugin } from "@opencode/plugin"
import type { KiroACPProvider } from "kiro-acp-ai-provider"
import { afterEach, expect, test, vi } from "vitest"
import { createEngineReporter, observeEngineModel, type EngineStatus } from "../src/server/engine"
import { createEngineWatcher, engineNotice } from "../src/tui/engine"

afterEach(() => vi.restoreAllMocks())

const fallback: EngineStatus = { engine: "v2", selection: "default", ready: true, fallbackReason: "--workspace-trust rejected" }
const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve() }

test("logs and retains active engine without reloading integrations; disposal blocks late reports", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {})
  const reload = vi.fn(async () => {})
  const reporter = createEngineReporter({ integration: { reload } } as unknown as Plugin.Context)
  reporter.report(undefined)
  reporter.report(fallback)
  reporter.report({ ...fallback })
  expect(log).toHaveBeenCalledExactlyOnceWith("[opencode-kiro] active engine: v2 (default); fallback: --workspace-trust rejected")
  expect(reload).not.toHaveBeenCalled()
  expect(reporter.read()).toEqual(fallback)
  reporter.dispose()
  reporter.report({ engine: "v3", selection: "explicit", ready: true })
  expect(reporter.read()).toEqual(fallback)
  expect(reload).not.toHaveBeenCalled()
})

test.each(["doStream", "doGenerate"] as const)("reports after %s startup, preserving receiver and result", async (method) => {
  let ready = false
  const result = { stream: "unchanged" }
  const model = { token: 5, async [method](value: number) { expect(this.token).toBe(value); ready = true; return result } }
  const provider = { getClient: () => ({ getEngineStatus: () => ({ ...fallback, ready }) }) } as unknown as KiroACPProvider
  const report = vi.fn()
  const observed = observeEngineModel(model, provider, report)
  const invoke = observed[method]
  if (typeof invoke !== "function") throw new Error("model method missing")
  expect(await invoke.call(observed, 5)).toBe(result)
  expect(report).toHaveBeenCalledExactlyOnceWith(fallback)
})

test("old SDK model results and original failures are unchanged", async () => {
  const failure = new Error("original failure")
  const model = { async doStream() { throw failure } }
  const report = vi.fn()
  const observed = observeEngineModel(model, {} as KiroACPProvider, report)
  await expect(observed.doStream()).rejects.toBe(failure)
  expect(report).toHaveBeenCalledWith(undefined)
})

test.each(["report", "status"])("a failing %s observer cannot replace the model result or original error", async (boundary) => {
  const failure = new Error("original model failure")
  const result = { stream: "unchanged" }
  const provider = { getClient: () => ({ getEngineStatus: () => {
    if (boundary === "status") throw new Error("status unavailable")
    return fallback
  } }) } as unknown as KiroACPProvider
  const model = { async doStream() { return result }, async doGenerate() { throw failure } }
  const observed = observeEngineModel(model, provider, () => { throw new Error("display failed") })
  await expect(observed.doStream()).resolves.toBe(result)
  await expect(observed.doGenerate()).rejects.toBe(failure)
})

test.each([undefined, {}, { ...fallback, ready: false }, { ...fallback, engine: "unknown" }, { ...fallback, selection: "unknown" }])(
  "does not show malformed or unready status %j", (status) => expect(engineNotice(status)).toBeUndefined(),
)

test("TUI shows RPC status and updates without refreshing integrations or providers", async () => {
  let listener!: (event: { data: unknown; location?: { directory: string } }) => void
  const show = vi.fn()
  const unsubscribe = vi.fn()
  const status = vi.fn(async () => fallback)
  const on = vi.fn((_name: "changed", handler: typeof listener) => { listener = handler; return unsubscribe })
  const watcher = createEngineWatcher({ location: { directory: "/project" }, ui: { toast: { show } },
    client: { rpc: () => ({ status, events: { on } }) } })
  await flush()
  expect(show).toHaveBeenCalledExactlyOnceWith({ title: "Kiro", message: "Engine v2 (default); fallback: --workspace-trust rejected", variant: "warning", duration: 10_000 })
  listener({ location: { directory: "/project" }, data: fallback })
  listener({ location: { directory: "/other" }, data: { engine: "v3", ready: true, selection: "explicit" } })
  expect(show).toHaveBeenCalledOnce()
  listener({ location: { directory: "/project" }, data: { engine: "v3", ready: true, selection: "explicit" } })
  expect(show).toHaveBeenLastCalledWith({ title: "Kiro", message: "Engine v3 (explicit)", variant: "info", duration: 5_000 })
  expect(status).toHaveBeenCalledExactlyOnceWith({}, { location: { directory: "/project" }, signal: expect.any(AbortSignal) })
  watcher.dispose()
  listener({ location: { directory: "/project" }, data: fallback })
  await flush()
  expect(show).toHaveBeenCalledTimes(2)
  expect(unsubscribe).toHaveBeenCalledOnce()
})

test("disposing during the RPC query suppresses a late toast", async () => {
  let resolve!: (value: unknown) => void
  const show = vi.fn()
  const watcher = createEngineWatcher({ location: { directory: "/project" }, ui: { toast: { show } }, client: { rpc: () => ({
    status: () => new Promise<unknown>((done) => { resolve = done }), events: { on: () => () => {} },
  }) } })
  watcher.dispose()
  resolve(fallback)
  await flush()
  expect(show).not.toHaveBeenCalled()
})
