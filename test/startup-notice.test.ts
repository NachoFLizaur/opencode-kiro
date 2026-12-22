import { afterEach, expect, test, vi } from "vitest"
import { createTuiHost, flush } from "./helpers/tui-host"

// Node resolves solid-js to its server build, where effects never run.
vi.mock("solid-js", () => vi.importActual("solid-js/dist/solid.js"))
vi.mock("@opentui/solid", () => ({}))

afterEach(() => vi.restoreAllMocks())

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
