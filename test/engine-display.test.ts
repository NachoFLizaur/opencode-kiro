import type { Plugin } from "@opencode/plugin"
import type { KiroACPProvider } from "kiro-acp-ai-provider"
import { afterEach, expect, test, vi } from "vitest"
import { createEngineReporter, observeEngineModel, type EngineStatus } from "../src/server/engine"
import { engineNotice } from "../src/tui/engine"
import { createTuiHost, flush } from "./helpers/tui-host"

// Node resolves solid-js to its server build, where effects never run.
vi.mock("solid-js", () => vi.importActual("solid-js/dist/solid.js"))
vi.mock("@opentui/solid", () => ({}))

afterEach(() => vi.restoreAllMocks())

const fallback: EngineStatus = { engine: "v2", selection: "default", ready: true, fallbackReason: "--workspace-trust rejected" }
const explicit: EngineStatus = { engine: "v3", selection: "explicit", ready: true }
const project = { directory: "/project" }
const other = { directory: "/other" }
const fallbackToast = {
  title: "Kiro", message: "Engine v2 (default); fallback: --workspace-trust rejected", variant: "warning", duration: 10_000,
}
const explicitToast = { title: "Kiro", message: "Engine v3 (explicit)", variant: "info", duration: 5_000 }
const engineHost = (statuses: Record<string, EngineStatus | null>, location?: typeof project) => {
  const host = createTuiHost(location)
  host.status.mockImplementation(async (id, from) => id === "kiro.engine" ? statuses[from!.directory] : { waiting: false })
  return host
}
const pendingEngineHost = (location: typeof project) => {
  const host = createTuiHost(location)
  const replies: Array<(value: unknown) => void> = []
  host.status.mockImplementation((id) => id === "kiro.engine" ?
    new Promise((resolve) => { replies.push(resolve) }) : Promise.resolve({ waiting: false }))
  return { ...host, replies }
}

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

test("TUI shows RPC status and updates once per change, only for its own location", async () => {
  const host = engineHost({ "/project": fallback }, project)
  const dispose = await host.setup()
  await flush()
  expect(host.show).toHaveBeenCalledExactlyOnceWith(fallbackToast)
  expect(host.status).toHaveBeenCalledWith("kiro.engine", project)
  host.engine(fallback, project)
  host.engine(explicit, other)
  host.engine(explicit)
  expect(host.show).toHaveBeenCalledOnce()
  host.engine(explicit, project)
  expect(host.show).toHaveBeenCalledTimes(2)
  expect(host.show).toHaveBeenLastCalledWith(explicitToast)
  await dispose()
})

test("switching location shows the new location's engine and ignores the old one's", async () => {
  const host = engineHost({ "/project": fallback, "/other": explicit }, project)
  const dispose = await host.setup()
  await flush()
  host.setLocation(other)
  await flush()
  expect(host.show).toHaveBeenCalledTimes(2)
  expect(host.show).toHaveBeenLastCalledWith(explicitToast)
  host.engine({ ...explicit, selection: "default" }, project)
  host.setLocation(project)
  await flush()
  expect(host.show).toHaveBeenCalledTimes(2)
  await dispose()
})

test("a reply for the previous location is dropped", async () => {
  const host = pendingEngineHost(project)
  const dispose = await host.setup()
  host.setLocation(other)
  host.replies[0]!(fallback)
  await flush()
  expect(host.show).not.toHaveBeenCalled()
  host.replies[1]!(explicit)
  await flush()
  expect(host.show).toHaveBeenCalledExactlyOnceWith(explicitToast)
  await dispose()
})

test("nothing is queried or shown until the location is known", async () => {
  const host = engineHost({ "/project": explicit })
  const dispose = await host.setup()
  host.connect()
  host.engine(explicit, project)
  await flush()
  expect(host.status).not.toHaveBeenCalled()
  expect(host.show).not.toHaveBeenCalled()
  host.setLocation(project)
  await flush()
  expect(host.show).toHaveBeenCalledExactlyOnceWith(explicitToast)
  await dispose()
})

test("an engine reported before the first connection is shown once connected", async () => {
  const statuses: Record<string, EngineStatus | null> = { "/project": null }
  const host = engineHost(statuses, project)
  const dispose = await host.setup()
  await flush()
  statuses["/project"] = explicit
  host.connect()
  await flush()
  expect(host.show).toHaveBeenCalledExactlyOnceWith(explicitToast)
  await dispose()
})

test("notices continue after a reconnect without repeating an unchanged engine", async () => {
  const statuses: Record<string, EngineStatus | null> = { "/project": fallback }
  const host = engineHost(statuses, project)
  const dispose = await host.setup()
  await flush()
  for (const status of [null, fallback]) {
    statuses["/project"] = status
    host.connect()
    await flush()
  }
  expect(host.show).toHaveBeenCalledOnce()
  host.engine(explicit, project)
  expect(host.show).toHaveBeenLastCalledWith(explicitToast)
  await dispose()
})

test("only the latest of two queries for one location counts", async () => {
  const host = pendingEngineHost(project)
  const dispose = await host.setup()
  host.connect()
  expect(host.replies).toHaveLength(2)
  host.replies[1]!(explicit)
  await flush()
  host.replies[0]!(fallback)
  await flush()
  expect(host.show).toHaveBeenCalledExactlyOnceWith(explicitToast)
  await dispose()
})

test("disposal ends every subscription, the location effect and pending queries", async () => {
  const host = pendingEngineHost(project)
  const dispose = await host.setup()
  await dispose()
  expect(host.listeners.size).toBe(0)
  host.replies[0]!(fallback)
  host.setLocation(other)
  await flush()
  expect(host.replies).toHaveLength(1)
  expect(host.show).not.toHaveBeenCalled()
})
