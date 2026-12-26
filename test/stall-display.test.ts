import { createEffect, createRoot } from "solid-js"
import { afterEach, expect, test, vi } from "vitest"
import type { LogoutLocation } from "../src/tui/logout"
import { createTuiHost, flush } from "./helpers/tui-host"

interface FakeNode { tag: string; props: Record<string, unknown>; children: unknown[] }

// Node resolves solid-js to its server build, where effects never run.
vi.mock("solid-js", () => vi.importActual("solid-js/dist/solid.js"))
vi.mock("@opentui/solid", () => ({
  createElement: (tag: string): FakeNode => ({ tag, props: {}, children: [] }),
  setProp: (node: FakeNode, key: string, value: unknown) => { node.props[key] = value },
  insertNode: (node: FakeNode, child: unknown) => { node.children.push(child) },
  insert: (node: FakeNode, content: unknown) => { node.children.push(content) },
}))

const project = { directory: "/project" }
const other = { directory: "/other" }
const stall = (id: string, sessionID = "ses_a", notice = `notice ${id}`) => ({ id, sessionID, notice })

/** Mounts the claim for a session and records every change of its line, like the host's renderer. */
function mount(host: ReturnType<typeof createTuiHost>, sessionID: string | (() => string)) {
  const claim = [...host.slots].find((slot) => slot.append === "session.composer.top")!
  const nodes: Array<FakeNode | null> = []
  const texts: Array<string | null> = []
  const unmount = createRoot((dispose) => {
    const node = claim.render({ get sessionID() { return typeof sessionID === "string" ? sessionID : sessionID() } }) as () => FakeNode | null
    createEffect(() => { nodes.push(node()) })
    createEffect(() => {
      const row = node()
      texts.push(row && ((row.children[0] as FakeNode).children[0] as () => string)())
    })
    return dispose
  })
  cleanups.push(unmount)
  return { nodes, texts, text: () => texts.at(-1) }
}

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { vi.useRealTimers(); for (const cleanup of cleanups.splice(0)) await cleanup() })

async function setup(location: LogoutLocation = project, open: Record<string, unknown> = {}) {
  const host = createTuiHost(location)
  host.setRunning(["ses_a", "ses_b"])
  host.status.mockImplementation(async (id, from) => id === "kiro.stall" ? open[from!.directory] ?? { stalls: [] } : null)
  const dispose = await host.setup()
  cleanups.push(dispose)
  await flush()
  return { ...host, dispose, open }
}
const queries = (host: { status: ReturnType<typeof createTuiHost>["status"] }) =>
  host.status.mock.calls.filter(([id]) => id === "kiro.stall").map(([, location]) => location)

test("a stall shows one line in its own session only and is confirmed once at its location", async () => {
  const host = await setup()
  const line = mount(host, "ses_a")
  const sibling = mount(host, "ses_b")
  expect(line.nodes).toEqual([null])
  host.stalls([stall("1")], project)
  expect(line.text()).toBe("notice 1")
  host.stalls([stall("1", "ses_a", "worse")], project)
  expect(line.text()).toBe("worse")
  expect(host.shown.mock.calls).toEqual([["1", project]])
  host.stalls([], project)
  expect(line.texts).toEqual([null, "notice 1", "worse", null])
  expect(sibling.nodes).toEqual([null])
  expect(host.show).not.toHaveBeenCalled()
})

test("the line is one row that is cut off instead of wrapped, in the muted colour", async () => {
  const host = createTuiHost(project)
  Object.assign(host.context, { theme: { text: { base: "#ffffff", muted: "#888888" } } })
  host.setRunning(["ses_a"])
  cleanups.push(await host.setup())
  const line = mount(host, "ses_a")
  host.stalls([stall("1")], project)
  const row = line.nodes.at(-1)!
  expect(row).toMatchObject({ tag: "box", props: { height: 1, flexShrink: 0, paddingLeft: 3 } })
  expect(row.children).toHaveLength(1)
  expect(row.children[0]).toMatchObject({ tag: "text", props: { height: 1, wrapMode: "none", truncate: true, fg: "#888888" } })
})

test("a line that returns is a new node, because the host destroys removed ones", async () => {
  const host = await setup()
  const line = mount(host, "ses_a")
  host.stalls([stall("1")], project)
  host.stalls([stall("1", "ses_a", "worse")], project)
  host.stalls([], project)
  host.stalls([stall("2")], project)
  expect(line.nodes.map((node) => node?.tag ?? null)).toEqual([null, "box", null, "box"])
  expect(line.nodes[3]).not.toBe(line.nodes[1])
})

test("the newest stall of a session wins and the older one returns when it ends", async () => {
  const host = await setup()
  const line = mount(host, "ses_a")
  host.stalls([stall("1"), stall("2"), stall("3", "ses_b")], project)
  expect(line.text()).toBe("notice 2")
  host.stalls([stall("1"), stall("3", "ses_b")], project)
  expect(line.text()).toBe("notice 1")
  expect(host.shown.mock.calls.map(([id]) => id)).toEqual(["1", "2"])
})

test("the line follows the session the slot shows", async () => {
  const { createSignal } = await import("solid-js")
  const host = await setup()
  const [session, setSession] = createSignal("ses_a")
  const line = mount(host, session)
  host.stalls([stall("1"), stall("2", "ses_b")], project)
  expect(line.text()).toBe("notice 1")
  setSession("ses_b")
  expect(line.text()).toBe("notice 2")
  setSession("ses_c")
  expect(line.text()).toBeNull()
})

test("stalls of another location are shown and confirmed there without touching this one's", async () => {
  const host = await setup()
  const line = mount(host, "ses_a")
  const elsewhere = mount(host, "ses_b")
  host.stalls([stall("1")], project)
  host.stalls([stall("2", "ses_b")], other)
  expect(host.shown.mock.calls).toEqual([["1", project], ["2", other]])
  host.stalls([], other)
  expect(line.text()).toBe("notice 1")
  expect(elsewhere.texts).toEqual([null, "notice 2", null])
})

test("a stall that began before the TUI is found by the first query and confirmed if its session is open", async () => {
  const host = createTuiHost(project)
  host.setRunning(["ses_a"])
  host.status.mockImplementation(async (id) => id === "kiro.stall" ? { stalls: [stall("1"), stall("2", "ses_b")] } : null)
  cleanups.push(await host.setup())
  const line = mount(host, "ses_a")
  await flush()
  expect(queries(host)).toEqual([project])
  expect(line.text()).toBe("notice 1")
  expect(host.shown.mock.calls).toEqual([["1", project]])
})

test("a stall of a session never opened here is not confirmed, but shown and confirmed once it is opened", async () => {
  const host = await setup()
  mount(host, "ses_a")
  host.stalls([stall("1", "ses_b")], other)
  host.stalls([stall("1", "ses_b", "worse")], other)
  expect(host.shown).not.toHaveBeenCalled()
  expect(mount(host, "ses_b").text()).toBe("worse")
  expect(host.shown.mock.calls).toEqual([["1", other]])
})

test("a session opened earlier still counts while another one is on screen", async () => {
  const { createSignal } = await import("solid-js")
  const host = await setup()
  const [session, setSession] = createSignal("ses_a")
  mount(host, session)
  setSession("ses_b")
  host.stalls([stall("1")], project)
  expect(host.shown.mock.calls).toEqual([["1", project]])
})

test("a stall is confirmed if any session of its family was opened", async () => {
  const host = await setup()
  host.setParents({ ses_child: "ses_a", ses_grandchild: "ses_child", ses_inner: "ses_b" })
  mount(host, "ses_a")
  host.stalls([stall("1", "ses_grandchild"), stall("2", "ses_b")], project)
  expect(host.shown.mock.calls.map(([id]) => id)).toEqual(["1"])
  mount(host, "ses_inner")
  expect(host.shown.mock.calls.map(([id]) => id)).toEqual(["1", "2"])
})

test("a subagent whose parent becomes known later is confirmed then", async () => {
  const host = await setup()
  mount(host, "ses_a")
  host.stalls([stall("1", "ses_child")], project)
  expect(host.shown).not.toHaveBeenCalled()
  host.setParents({ ses_child: "ses_a" })
  expect(host.shown.mock.calls).toEqual([["1", project]])
})

test("without a known root a session stands for itself", async () => {
  const host = await setup()
  Object.assign(host.context.data.session, { root: () => undefined })
  mount(host, "ses_a")
  host.stalls([stall("1"), stall("2", "ses_b")], project)
  expect(host.shown.mock.calls).toEqual([["1", project]])
})

test("a stall is confirmed once, also when it leaves and returns or its session is opened again", async () => {
  const host = await setup()
  mount(host, "ses_a")
  host.stalls([stall("1")], other)
  host.connect()
  host.stalls([stall("1")], other)
  mount(host, "ses_a")
  expect(host.shown.mock.calls).toEqual([["1", other]])
})

test("opening another location queries it", async () => {
  const host = await setup(project, { "/other": { stalls: [stall("1")] } })
  const line = mount(host, "ses_a")
  host.setLocation(other)
  await flush()
  expect(queries(host)).toEqual([project, other])
  expect(line.text()).toBe("notice 1")
  expect(host.shown.mock.calls).toEqual([["1", other]])
})

test("nothing is queried until the location is known", async () => {
  const host = createTuiHost()
  cleanups.push(await host.setup())
  host.connect()
  await flush()
  expect(queries(host)).toEqual([])
  host.setLocation(project)
  await flush()
  expect(queries(host)).toEqual([project])
})

test("a reconnect drops stalls whose end was missed, here and at other locations", async () => {
  const host = await setup()
  const line = mount(host, "ses_a")
  const elsewhere = mount(host, "ses_b")
  host.stalls([stall("1")], project)
  host.stalls([stall("2", "ses_b")], other)
  host.connect()
  expect(line.text()).toBe("notice 1")
  expect(elsewhere.text()).toBeNull()
  await flush()
  expect(line.text()).toBeNull()
  expect(queries(host)).toEqual([project, project])
})

test("a stall still open after a reconnect keeps its line without another confirmation", async () => {
  const host = await setup()
  const line = mount(host, "ses_a")
  host.stalls([stall("1")], project)
  host.open["/project"] = { stalls: [stall("1")] }
  host.connect()
  await flush()
  expect(line.texts).toEqual([null, "notice 1"])
  expect(host.shown).toHaveBeenCalledOnce()
})

test("a server that lost the RPC across a reconnect leaves no line", async () => {
  const host = await setup()
  const line = mount(host, "ses_a")
  host.stalls([stall("1")], project)
  host.status.mockRejectedValue({ type: "rpc.unavailable", message: "RPC is unavailable: kiro.stall" })
  host.connect()
  await flush()
  expect(line.text()).toBeNull()
})

/** A host with one open stall whose status calls fail in transit after a reconnect. */
async function failing() {
  const host = await setup()
  const line = mount(host, "ses_a")
  host.stalls([stall("1")], project)
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  host.status.mockClear().mockRejectedValue(new Error("fetch failed"))
  host.connect()
  await vi.advanceTimersByTimeAsync(0)
  expect(queries(host)).toHaveLength(1)
  return { ...host, line }
}

test("a failed status call keeps the line and is repeated until the current list arrives", async () => {
  const host = await failing()
  expect(host.line.text()).toBe("notice 1")
  await vi.advanceTimersByTimeAsync(4_000)
  expect(queries(host).length).toBeGreaterThan(1)
  expect(host.line.text()).toBe("notice 1")
  host.status.mockClear().mockResolvedValue({ stalls: [stall("2")] })
  await vi.advanceTimersByTimeAsync(10_000)
  expect(host.line.text()).toBe("notice 2")
  expect(queries(host)).toHaveLength(1)
  expect(vi.getTimerCount()).toBe(0)
})

test("a status call that keeps failing for a minute clears the line and is given up until the next event or reconnect", async () => {
  const host = await failing()
  await vi.advanceTimersByTimeAsync(59_999)
  expect(queries(host)).toHaveLength(30)
  expect(host.line.text()).toBe("notice 1")
  await vi.advanceTimersByTimeAsync(1)
  expect(queries(host)).toHaveLength(31)
  expect(host.line.text()).toBeNull()
  expect(vi.getTimerCount()).toBe(0)
  await vi.advanceTimersByTimeAsync(120_000)
  expect(queries(host)).toHaveLength(31)

  host.stalls([stall("1", "ses_a", "worse")], project)
  expect(host.line.text()).toBe("worse")
  host.status.mockClear()
  host.connect()
  await vi.advanceTimersByTimeAsync(59_999)
  expect(queries(host)).toHaveLength(30)
  expect(host.line.text()).toBe("worse")
  await vi.advanceTimersByTimeAsync(1)
  expect(host.line.text()).toBeNull()
  expect(vi.getTimerCount()).toBe(0)
})

test("a reconnect or another location in between starts a new count", async () => {
  const host = await failing()
  await vi.advanceTimersByTimeAsync(40_000)
  host.connect()
  await vi.advanceTimersByTimeAsync(40_000)
  expect(host.line.text()).toBe("notice 1")
  host.setLocation(other)
  host.setLocation(project)
  await vi.advanceTimersByTimeAsync(59_999)
  expect(host.line.text()).toBe("notice 1")
  await vi.advanceTimersByTimeAsync(1)
  expect(host.line.text()).toBeNull()
  expect(vi.getTimerCount()).toBe(0)
})

test("a failed status call is not repeated after an event of that location", async () => {
  const host = await failing()
  host.stalls([stall("2", "ses_b")], other)
  expect(vi.getTimerCount()).toBe(1)
  host.stalls([stall("1", "ses_a", "worse")], project)
  expect(vi.getTimerCount()).toBe(0)
  await vi.advanceTimersByTimeAsync(10_000)
  expect(queries(host)).toHaveLength(1)
  expect(host.line.text()).toBe("worse")
})

test("a failed status call is not repeated once another location or none is open", async () => {
  const host = await failing()
  host.status.mockResolvedValue({ stalls: [] })
  host.setLocation(other)
  await vi.advanceTimersByTimeAsync(10_000)
  expect(queries(host)).toEqual([project, other])
  host.status.mockRejectedValue(new Error("fetch failed"))
  host.connect()
  await vi.advanceTimersByTimeAsync(0)
  host.setLocation(undefined)
  expect(vi.getTimerCount()).toBe(0)
})

test("a failure that arrives after the location changed starts no repetition", async () => {
  const host = await setup()
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  let fail!: (error: Error) => void
  host.status.mockClear().mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject }))
  host.connect()
  host.setLocation(other)
  fail(new Error("fetch failed"))
  await vi.advanceTimersByTimeAsync(10_000)
  expect(queries(host)).toEqual([project, other])
})

test("disposal ends the repetition of a failed status call", async () => {
  const host = await failing()
  await host.dispose()
  expect(vi.getTimerCount()).toBe(0)
  await vi.advanceTimersByTimeAsync(10_000)
  expect(queries(host)).toHaveLength(1)
})

test("a reply older than an event, a newer query or a reconnect is dropped", async () => {
  const host = await setup()
  const replies: Array<(value: unknown) => void> = []
  host.status.mockImplementation((id) => id === "kiro.stall" ? new Promise((resolve) => { replies.push(resolve) }) : Promise.resolve(null))
  const line = mount(host, "ses_a")
  host.connect()
  host.stalls([], project)
  replies[0]!({ stalls: [stall("1")] })
  await flush()
  expect(line.nodes).toEqual([null])

  host.setLocation(other)
  host.setLocation(project)
  host.connect()
  replies[1]!({ stalls: [stall("2")] })
  replies[2]!({ stalls: [stall("3")] })
  await flush()
  expect(line.nodes).toEqual([null])
  expect(host.shown).not.toHaveBeenCalled()
  replies[3]!({ stalls: [stall("4")] })
  await flush()
  expect(line.text()).toBe("notice 4")
})

test("the line hides while its session is idle and shows again when it runs", async () => {
  const host = await setup()
  const line = mount(host, "ses_a")
  host.stalls([stall("1")], project)
  host.setRunning(["ses_b"])
  expect(line.text()).toBeNull()
  host.setRunning(["ses_a"])
  expect(line.texts).toEqual([null, "notice 1", null, "notice 1"])
})

test("malformed data is ignored", async () => {
  const host = await setup(project, { "/project": { waiting: true } })
  const line = mount(host, "ses_a")
  host.stalls([stall("1")], project)
  for (const data of [undefined, null, 5, {}, { stalls: null }, { stalls: "1" }]) host.emit("rpc.kiro.stall.changed", data, project)
  host.stalls([stall("2")])
  expect(line.texts).toEqual([null, "notice 1"])
  host.stalls([null, 5, {}, { id: "3", sessionID: "ses_a" }, { ...stall("4"), notice: "" }, { ...stall("5"), id: 5 }], project)
  expect(line.text()).toBeNull()
  expect(host.shown.mock.calls).toEqual([["1", project]])
})

test("a rejected confirmation is ignored and the line stays", async () => {
  const unhandled = vi.fn()
  process.on("unhandledRejection", unhandled)
  try {
    const host = await setup()
    host.shown.mockRejectedValue(new Error("disconnected"))
    const line = mount(host, "ses_a")
    host.stalls([stall("1")], project)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(line.text()).toBe("notice 1")
    expect(unhandled).not.toHaveBeenCalled()
  } finally {
    process.off("unhandledRejection", unhandled)
  }
})

test("an older server half shows nothing", async () => {
  const host = createTuiHost(project)
  host.setRunning(["ses_a"])
  host.status.mockRejectedValue({ type: "rpc.unavailable", message: "RPC is unavailable: kiro.stall" })
  cleanups.push(await host.setup())
  await flush()
  expect(mount(host, "ses_a").nodes).toEqual([null])
  expect(host.shown).not.toHaveBeenCalled()
})

test("disposal ends the claim, every subscription and pending calls", async () => {
  const host = await setup()
  let reply!: (value: unknown) => void
  host.status.mockImplementation(() => new Promise((resolve) => { reply = resolve }))
  host.connect()
  mount(host, "ses_a")
  expect(host.slots.size).toBe(3)
  await host.dispose()
  expect(host.slots.size).toBe(0)
  expect(host.listeners.size).toBe(0)
  expect(host.signals.every((signal) => signal.aborted)).toBe(true)
  reply({ stalls: [stall("1")] })
  host.setLocation(other)
  await flush()
  expect(host.shown).not.toHaveBeenCalled()
})
