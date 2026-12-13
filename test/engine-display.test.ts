import type { Plugin } from "@opencode/plugin"
import type { KiroACPProvider } from "kiro-acp-ai-provider"
import { afterEach, expect, test, vi } from "vitest"
import { createEngineReporter, observeEngineModel, writeEngineStatus, type EngineStatus } from "../src/server/engine"
import { createEngineWatcher, engineNotice } from "../src/tui/engine"

afterEach(() => vi.restoreAllMocks())

const fallback: EngineStatus = { engine: "v2", selection: "default", ready: true, fallbackReason: "--workspace-trust rejected" }
const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve() }

test("logs and publishes active engine and cause once; disposal blocks late reports", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {})
  const reload = vi.fn(async () => {})
  const reporter = createEngineReporter({ integration: { reload } } as unknown as Plugin.Context)
  reporter.report(undefined)
  reporter.report(fallback)
  reporter.report({ ...fallback })
  expect(log).toHaveBeenCalledExactlyOnceWith("[opencode-kiro] active engine: v2 (default); fallback: --workspace-trust rejected")
  expect(reload).toHaveBeenCalledOnce()
  const ref = { id: "kiro", name: "Kiro", metadata: { retained: 1, kiroLoggedOut: { stage: "suspected" } } }
  writeEngineStatus(ref, reporter.read())
  expect(ref.metadata).toEqual({ retained: 1, kiroLoggedOut: { stage: "suspected" }, kiroEngine: fallback })
  reporter.dispose()
  reporter.report({ engine: "v3", selection: "explicit", ready: true })
  expect(reporter.read()).toEqual(fallback)
  expect(reload).toHaveBeenCalledOnce()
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

test("TUI shows a warning toast for fallback, an info toast for v3, and deduplicates refreshes", async () => {
  let status: EngineStatus = fallback
  const show = vi.fn()
  const invalidate = vi.fn()
  const sync = vi.fn(async () => {})
  const watcher = createEngineWatcher({ location: { directory: "/project" }, ui: { toast: { show } },
    data: { location: { integration: { invalidate, sync, list: () => [{ id: "kiro", connections: [], metadata: { kiroEngine: status } }] } } } })
  watcher.handle({})
  watcher.handle({})
  await flush()
  expect(show).toHaveBeenCalledExactlyOnceWith({ title: "Kiro", message: "Engine v2 (default); fallback: --workspace-trust rejected", variant: "warning", duration: 10_000 })
  status = { engine: "v3", ready: true, selection: "explicit" }
  watcher.handle({ location: { directory: "/other" } })
  await flush()
  expect(show).toHaveBeenCalledOnce()
  watcher.handle({})
  await flush()
  expect(show).toHaveBeenLastCalledWith({ title: "Kiro", message: "Engine v3 (explicit)", variant: "info", duration: 5_000 })
  expect(invalidate).toHaveBeenCalledWith({ directory: "/project" })
  expect(sync).toHaveBeenCalledTimes(3)
  watcher.dispose()
  watcher.handle({})
  await flush()
  expect(show).toHaveBeenCalledTimes(2)
})

test("disposing during metadata sync suppresses a late toast", async () => {
  let resolve!: () => void
  const show = vi.fn()
  const watcher = createEngineWatcher({ location: undefined, ui: { toast: { show } }, data: { location: { integration: {
    invalidate() {}, sync: () => new Promise<void>((done) => { resolve = done }),
    list: () => [{ id: "kiro", connections: [], metadata: { kiroEngine: fallback } }],
  } } } })
  watcher.handle({})
  await flush()
  watcher.dispose()
  resolve()
  await flush()
  expect(show).not.toHaveBeenCalled()
})
