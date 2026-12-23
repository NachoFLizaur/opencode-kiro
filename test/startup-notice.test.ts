import { afterEach, expect, test, vi } from "vitest"
import { createTuiHost, flush } from "./helpers/tui-host"

// Node resolves solid-js to its server build, where effects never run.
vi.mock("solid-js", () => vi.importActual("solid-js/dist/solid.js"))
vi.mock("@opentui/solid", () => ({}))

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

const project = { directory: "/project" }
const other = { directory: "/other" }
const engine = { engine: "v3", selection: "default", ready: true }
const startingToast = { title: "Kiro", message: "Kiro is starting…", variant: "info", duration: 15_000 }
const engineToast = { title: "Kiro", message: "Engine v3 (default)", variant: "info", duration: 5_000 }

test.each([false, true])("the TUI shows one startup toast and then the engine line once (engine event: %s)", async (event) => {
  const host = createTuiHost(project)
  host.status.mockImplementation(async (id) => id === "kiro.startup" ? { waiting: false } : engine)
  const dispose = await host.setup()
  await flush()
  expect(host.show).toHaveBeenCalledExactlyOnceWith(engineToast)
  host.show.mockClear()
  host.startup(true, other)
  expect(host.show).not.toHaveBeenCalled()
  host.startup(true, project)
  host.startup(true, project)
  expect(host.show).toHaveBeenCalledExactlyOnceWith(startingToast)
  if (event) host.engine(engine, project)
  expect(host.show).toHaveBeenCalledOnce()
  host.startup(false, project)
  await flush()
  expect(host.show).toHaveBeenCalledTimes(2)
  expect(host.show).toHaveBeenLastCalledWith(engineToast)
  await dispose()
})

test("a startup event wins over an older status reply", async () => {
  const host = createTuiHost(project)
  let reply!: (value: unknown) => void
  host.status.mockImplementation((id) => id === "kiro.startup" ?
    new Promise((resolve) => { reply = resolve }) : Promise.resolve(null))
  const dispose = await host.setup()
  host.startup(false, project)
  reply({ waiting: true })
  await flush()
  expect(host.show).not.toHaveBeenCalled()
  await dispose()
})

test("an older engine query cannot replace a newer engine notice when startup ends", async () => {
  const host = createTuiHost(project)
  const replies: Array<(value: unknown) => void> = []
  host.status.mockImplementation((id) => id === "kiro.engine" ?
    new Promise((resolve) => { replies.push(resolve) }) : Promise.resolve({ waiting: false }))
  const dispose = await host.setup()
  host.startup(true, project)
  host.startup(false, project)
  host.engine({ ...engine, engine: "v2" }, project)
  for (const reply of replies) reply(engine)
  await flush()
  expect(host.show.mock.calls.map(([toast]) => toast.message)).toEqual(["Kiro is starting…", "Engine v2 (default)"])
  await dispose()
})

/** Fake clock plus the time of every starting notice; project "other" is never waiting. */
async function waitingHost() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: 0 })
  const host = createTuiHost(project)
  let waiting = true
  host.status.mockImplementation(async (id, from) => id === "kiro.startup" ? { waiting: waiting && from!.directory === "/project" } : null)
  const starts: number[] = []
  host.show.mockImplementation((toast) => { if (toast.message === startingToast.message) starts.push(Date.now()) })
  const dispose = await host.setup()
  await flush()
  return { ...host, dispose, starts, end() { waiting = false; host.startup(false, project) } }
}

test("the starting notice stays without a gap until the wait ends", async () => {
  const host = await waitingHost()
  await vi.advanceTimersByTimeAsync(40_000)
  expect(host.starts[0]).toBe(0)
  for (const [index, at] of host.starts.entries()) {
    expect((host.starts[index + 1] ?? 40_000) - at).toBeLessThan(startingToast.duration)
  }
  const shown = host.show.mock.calls.length
  host.status.mockResolvedValue(engine)
  host.end()
  await flush()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(host.show.mock.calls.slice(shown)).toEqual([[engineToast]])
  await host.dispose()
  expect(vi.getTimerCount()).toBe(0)
})

test("the starting notice is not shown again after disposal", async () => {
  const host = await waitingHost()
  await host.dispose()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(host.starts).toEqual([0])
  expect(vi.getTimerCount()).toBe(0)
})

test("the starting notice pauses while another project is open", async () => {
  const host = await waitingHost()
  host.setLocation(other)
  await flush()
  await vi.advanceTimersByTimeAsync(30_000)
  expect(host.starts).toEqual([0])
  expect(vi.getTimerCount()).toBe(0)
  host.setLocation(project)
  await flush()
  await vi.advanceTimersByTimeAsync(14_000)
  expect(host.starts).toEqual([0, 30_000, 44_000])
  await host.dispose()
})
