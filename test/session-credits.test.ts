import { batch, createEffect, createRoot, createSignal } from "solid-js"
import { afterEach, describe, expect, test, vi } from "vitest"
import { createTuiHost } from "./helpers/tui-host"

interface FakeNode { tag: string; children: unknown[] }

// Node resolves solid-js to its server build, where effects never run.
vi.mock("solid-js", () => vi.importActual("solid-js/dist/solid.js"))
vi.mock("@opentui/solid", () => ({
  createElement: (tag: string): FakeNode => ({ tag, children: [] }),
  setProp: () => {},
  insertNode: (node: FakeNode, child: unknown) => { node.children.push(child) },
  insert: (node: FakeNode, content: unknown) => { node.children.push(content) },
}))

interface Row {
  id: string
  type: string
  model?: { id: string; providerID: string }
  previous?: { id: string; providerID: string }
  content?: Array<{ type: string; text: string; native?: { credits: number; creditsUnit?: string } }>
}
interface Query { sessionID: string; type?: string; order?: "asc" | "desc"; limit?: number; cursor?: string }

const NEWEST = 20
const PAGE = 50
let ids = 0
const row = (type: string, rest: Partial<Row> = {}): Row => ({ id: `msg_${++ids}`, type, ...rest })
const user = () => row("user")
const kiro = (credits?: number, creditsUnit = "credit") => row("assistant", {
  model: { id: "auto", providerID: "kiro" },
  content: [{ type: "text", text: "answer", ...(credits === undefined ? {} : { native: { credits, creditsUnit } }) }],
})
const foreign = () => row("assistant", { model: { id: "gpt", providerID: "openai" }, content: [{ type: "text", text: "answer" }] })
const switched = (from: string, to: string) =>
  row("model-switched", { model: { id: "m", providerID: to }, previous: { id: "m", providerID: from } })
/** Alternating user and assistant messages, ending with an assistant one; every answer has its own price. */
const turns = (messages: number) => Array.from({ length: messages }, (_, index) =>
  (messages - index) % 2 ? kiro(1 + (index % 7)) : user())
const spent = (rows: readonly Row[]) => rows.reduce((sum, { content }) => sum + (content?.[0]?.native?.credits ?? 0), 0)

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { vi.useRealTimers(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise<void>((resolve) => setImmediate(resolve)) }

/** A server with OpenCode's paging rules, and a host that loads messages from it like OpenCode's TUI. */
async function setup(sessions: Record<string, Row[]>) {
  const host = createTuiHost()
  const older = new Map<string, string | undefined>()
  const queries: Query[] = []
  const held: Array<() => void> = []
  const control = { hold: false, down: false, batched: true }

  const page = (input: Query) => {
    if (input.cursor && input.order) throw new Error("Cursor cannot be combined with order")
    const from = input.cursor ? JSON.parse(input.cursor) as { id: string; order: "asc" | "desc" } : undefined
    const order = from?.order ?? input.order ?? "desc"
    const all = order === "asc" ? sessions[input.sessionID]! : sessions[input.sessionID]!.toReversed()
    const at = from ? all.findIndex(({ id }) => id === from.id) : -1
    const rest = from && at < 0 ? [] : all.slice(at + 1)
    const data = rest.filter(({ type }) => !input.type || type === input.type).slice(0, input.limit ?? 50)
    const last = data.at(-1)
    return structuredClone({ data, cursor: { next: last && JSON.stringify({ id: last.id, order }) } })
  }
  host.listMessages.mockImplementation(async (input, options) => {
    const query = input as Query
    expect(query.limit).toBeLessThanOrEqual(200)
    queries.push(query)
    if (control.down) throw new Error("fetch failed")
    const reply = page(query)
    if (control.hold) await new Promise<void>((resolve, reject) => {
      held.push(resolve)
      options?.signal?.addEventListener("abort", () => reject(options.signal!.reason))
    })
    return reply
  })

  const set = (id: string, rows: readonly Row[]) => host.setLoaded((before) => ({ ...before, [id]: rows }))
  const rows = (id: string) => (host.loaded()[id] ?? []) as readonly Row[]
  const reload = (id: string) => {
    const newest = page({ sessionID: id, limit: NEWEST, order: "desc" })
    older.set(id, newest.cursor.next)
    set(id, newest.data.toReversed())
  }
  cleanups.push(await host.setup())

  const mount = (sessionID: string | (() => string), slot = "prompt.footer.status") => {
    const claim = [...host.slots].find((entry) => entry.append === slot)!
    const shown: Array<string | null> = []
    const unmount = createRoot((dispose) => {
      const view = claim.render({ get sessionID() { return typeof sessionID === "string" ? sessionID : sessionID() } }) as () => FakeNode | null
      createEffect(() => {
        const node = view()
        const text = slot === "sidebar.content" ? (node?.children[1] as FakeNode | undefined) : node
        shown.push(text ? (text.children[0] as () => string)() : null)
      })
      return dispose
    })
    cleanups.push(unmount)
    return {
      shown, unmount, text: () => shown.at(-1),
      total: () => shown.at(-1) == null ? undefined : Number(shown.at(-1)!.split(" ")[0]!.replaceAll(",", "")),
      totals: () => shown.filter((text) => text !== null).map((text) => Number(text.split(" ")[0]!.replaceAll(",", ""))),
    }
  }
  return {
    ...host, control, queries, mount, reload, rows, sessions,
    limits: () => queries.map(({ limit }) => limit),
    server: (id: string) => sessions[id]!,
    truth: (id = "ses") => spent(sessions[id]!),
    scroll(id = "ses") {
      const cursor = older.get(id)
      if (!cursor) return false
      const next = page({ sessionID: id, limit: NEWEST, cursor })
      older.set(id, next.cursor.next)
      set(id, [...next.data.toReversed(), ...rows(id)])
      return next.data.length > 0
    },
    /** A new row that the server stores and the host learns from an event. */
    add(added: Row, id = "ses") {
      sessions[id]!.push(added)
      set(id, [...rows(id), structuredClone(added)])
      return added
    },
    /** The end of an answer: the server has the credits, the host's live row does not. */
    finish(answer: Row, credits: number, id = "ses") {
      answer.content![0]!.native = { credits, creditsUnit: "credit" }
      host.emit("session.text.ended", { sessionID: id, assistantMessageID: answer.id, ordinal: 0, native: { credits, creditsUnit: "credit" } })
      set(id, [...rows(id)])
    },
    commitUndo(to: Row, id = "ses") { sessions[id]!.splice(sessions[id]!.indexOf(to)) },
    /** The host cuts its list before plugins hear of the event, normally both in one batch. */
    hearUndo(to: Row, id = "ses", kept: Row[] = []) {
      const at = rows(id).findIndex((entry) => entry.id === to.id)
      const run = control.batched ? batch : (update: () => void) => update()
      run(() => {
        set(id, at < 0 ? kept : rows(id).slice(0, at))
        host.emit("session.revert.committed", { sessionID: id, to: to.id })
      })
      if (at < 0) older.delete(id)
      return at < 0
    },
    undo(to: Row, id = "ses") {
      this.commitUndo(to, id)
      if (this.hearUndo(to, id)) reload(id)
    },
    evict(id = "ses") { set(id, []); older.delete(id) },
    async release(count = held.length) { for (const resolve of held.splice(0, count)) resolve(); await settle() },
  }
}

/** Opens one session in the chip. */
async function open(rows: Row[]) {
  const app = await setup({ ses: rows })
  const chip = app.mount("ses")
  app.reload("ses")
  await settle()
  return { ...app, chip }
}
const rising = (totals: number[]) => expect(totals).toEqual(totals.toSorted((a, b) => a - b))

describe("reopened sessions", () => {
  test.each([[33, [1, PAGE]], [2_000, [1, ...Array<number>(20).fill(PAGE)]]])("%i messages show the whole total", async (count, limits) => {
    const app = await open(turns(count))
    expect(app.chip.total()).toBe(app.truth())
    expect(app.chip.totals()).toEqual([app.truth()])
    expect(app.limits()).toEqual(limits)
    expect(app.queries.every(({ type, cursor, order }) => type === "assistant" && (cursor ? !order : order === "asc"))).toBe(true)
  })

  test.each([[1, 1], [6, 1], [20, 1], [21, 2], [22, 2]])("%i messages cost %i requests", async (count, requests) => {
    const app = await open(turns(count))
    expect(app.chip.total()).toBe(app.truth())
    expect(app.queries).toHaveLength(requests)
    expect(app.queries[0]).toEqual({ sessionID: "ses", type: "assistant", order: "asc", limit: 1 })
  })

  test("nothing is shown until the whole total is known, and the box shows it with the chip after one scan", async () => {
    const app = await setup({ ses: turns(200) })
    app.control.hold = true
    const chip = app.mount("ses")
    const box = app.mount("ses", "sidebar.content")
    app.reload("ses")
    await settle()
    await app.release()
    expect([chip.text(), box.text()]).toEqual([null, null])
    app.control.hold = false
    await app.release()
    expect([chip.total(), box.total()]).toEqual([app.truth(), app.truth()])
    expect(app.limits()).toEqual([1, PAGE, PAGE])
  })

  test("an empty and a new session cost at most one request", async () => {
    const app = await open([])
    expect(app.queries).toHaveLength(0)
    app.add(user())
    await settle()
    const answer = app.add(kiro())
    app.finish(answer, 3)
    await settle()
    expect(app.chip.shown.filter((text) => text !== null).at(-1)).toBe("3 credits")
    expect(app.queries).toHaveLength(1)
  })

  test("a compaction and a fork keep the whole total", async () => {
    const rows = turns(60)
    rows.splice(45, 0, row("compaction"))
    const app = await open(rows)
    expect(app.chip.total()).toBe(app.truth())
    app.sessions.fork = structuredClone(rows).map((entry) => ({ ...entry, id: `${entry.id}_fork` }))
    const fork = app.mount("fork")
    app.reload("fork")
    await settle()
    expect(fork.total()).toBe(app.truth())
  })

  test("the unit is that of the most recent answer that has one", async () => {
    const app = await open([kiro(1, "token"), ...Array.from({ length: 30 }, user), kiro(2, "")])
    expect(app.chip.text()).toBe("3 tokens")
    app.finish(app.add(kiro()), 4)
    expect(app.chip.text()).toBe("7 credits")
  })
})

describe("while the session goes on", () => {
  test("scrolling to the start never counts a message twice", async () => {
    const app = await open(turns(170))
    const before = app.queries.length
    while (app.scroll()) await settle()
    expect(app.rows("ses")).toHaveLength(170)
    expect(new Set(app.chip.totals())).toEqual(new Set([app.truth()]))
    expect(app.queries).toHaveLength(before)
  })

  test("scrolling during the scan", async () => {
    const app = await setup({ ses: turns(400) })
    app.control.hold = true
    const chip = app.mount("ses")
    app.reload("ses")
    await settle()
    for (let i = 0; i < 8; i++) { app.scroll(); await app.release(1) }
    app.control.hold = false
    await app.release()
    expect(new Set(chip.totals())).toEqual(new Set([app.truth()]))
  })

  test("a new answer during and after the scan", async () => {
    const app = await setup({ ses: turns(200) })
    app.control.hold = true
    const chip = app.mount("ses")
    app.reload("ses")
    await settle()
    app.add(user())
    app.finish(app.add(kiro()), 11)
    await app.release()
    app.control.hold = false
    await app.release()
    expect(chip.total()).toBe(app.truth())
    const before = app.queries.length
    const answer = app.add(kiro())
    expect(chip.total()).toBe(app.truth())
    app.finish(answer, 13)
    await settle()
    expect(chip.total()).toBe(app.truth())
    expect(app.queries).toHaveLength(before)
    rising(chip.totals())
  })

  test("the newest messages alone after a gap, without a dip", async () => {
    const app = await open(turns(120))
    const before = app.queries.length
    const shown = app.chip.shown.length
    app.server("ses").push(...turns(130))
    app.reload("ses")
    await settle()
    expect(app.chip.shown.slice(shown)).not.toContain(null)
    expect(app.chip.total()).toBe(app.truth())
    rising(app.chip.totals())
    expect(app.queries.length - before).toBeLessThanOrEqual(3)
    app.connect()
    await settle()
    expect(app.queries.length - before).toBeLessThanOrEqual(3)
  })

  test("a gap in a session that was loaded completely at first", async () => {
    const app = await open(turns(9))
    app.server("ses").push(...turns(80))
    app.reload("ses")
    await settle()
    expect(app.chip.total()).toBe(app.truth())
    rising(app.chip.totals())
  })

  test("an evicted session shows nothing and is right when it is loaded again", async () => {
    const app = await open(turns(90))
    app.evict()
    expect(app.chip.text()).toBeNull()
    app.server("ses").push(...turns(30))
    app.reload("ses")
    await settle()
    expect(app.chip.total()).toBe(app.truth())
    rising(app.chip.totals())
  })

  test("an eviction during the scan pauses it until the session is loaded again", async () => {
    const app = await setup({ ses: turns(500) })
    app.control.hold = true
    const chip = app.mount("ses")
    app.reload("ses")
    await settle()
    await app.release()
    app.evict()
    app.control.hold = false
    await app.release()
    const paused = app.queries.length
    await settle()
    expect(app.queries).toHaveLength(paused)
    app.reload("ses")
    await settle()
    expect(chip.totals()).toEqual([app.truth()])
  })
})

describe("once the list was empty, the last total is not shown again", () => {
  test.each(["reads it again at once", "waits for the next turn"])("after an undo, when the host %s", async (reaction) => {
    const app = await open(turns(300))
    const to = app.server("ses")[151]!
    const from = app.chip.shown.length
    app.commitUndo(to)
    app.hearUndo(to)
    if (reaction === "reads it again at once") app.reload("ses")
    await settle()
    app.add(user())
    await settle()
    expect(new Set(app.chip.shown.slice(from))).toEqual(new Set([null, `${app.truth()} credits`]))
    expect(app.chip.total()).toBe(app.truth())
  })

  test.each(["shown", "not shown"])("after an eviction while the session is %s", async (state) => {
    const app = await setup({ one: turns(80), two: turns(30) })
    const [session, setSession] = createSignal("one")
    const chip = app.mount(session)
    app.reload("one")
    app.reload("two")
    await settle()
    expect(chip.total()).toBe(app.truth("one"))
    if (state === "not shown") setSession("two")
    await settle()
    app.evict("one")
    app.server("one").push(...turns(60))
    app.control.hold = true
    app.reload("one")
    const from = chip.shown.length
    setSession("one")
    await settle()
    expect(chip.text()).toBeNull()
    app.control.hold = false
    await app.release()
    expect(new Set(chip.shown.slice(from).filter((text) => text !== null))).toEqual(new Set([`${app.truth("one")} credits`]))
  })

  test("and a failed reading counts the known messages", async () => {
    const app = await open(turns(300))
    const old = app.truth()
    app.control.down = true
    app.evict()
    app.server("ses").push(...turns(60))
    const from = app.chip.shown.length
    app.reload("ses")
    await settle()
    const known = old + spent(app.rows("ses")) - spent(app.server("ses").slice(280, 300))
    expect(new Set(app.chip.shown.slice(from).filter((text) => text !== null))).toEqual(new Set([`${known} credits`]))
    app.evict()
    app.control.down = false
    const again = app.chip.shown.length
    app.reload("ses")
    await settle()
    expect(new Set(app.chip.shown.slice(again).filter((text) => text !== null))).toEqual(new Set([`${app.truth()} credits`]))
  })

  test("also when a request fails while the list is empty", async () => {
    const app = await open(turns(300))
    app.server("ses").push(...turns(60))
    let fail!: (error: Error) => void
    app.listMessages.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject }))
    app.reload("ses")
    await settle()
    app.evict()
    fail(new Error("fetch failed"))
    await settle()
    const from = app.chip.shown.length
    app.reload("ses")
    await settle()
    expect(app.chip.text()).toBe(`${app.truth()} credits`)
    expect(new Set(app.chip.shown.slice(from).filter((text) => text !== null))).toEqual(new Set([`${app.truth()} credits`]))
  })
})

describe("undo", () => {
  test("inside the loaded messages", async () => {
    const app = await open(turns(100))
    const before = app.queries.length
    app.undo(app.server("ses")[90]!)
    expect(app.chip.total()).toBe(app.truth())
    await settle()
    expect(app.chip.total()).toBe(app.truth())
    expect(app.queries).toHaveLength(before)
  })

  test("of every loaded answer, with a row left before them", async () => {
    const app = await open([...turns(40), ...Array.from({ length: 5 }, user), ...turns(16)])
    app.undo(app.server("ses")[43]!)
    await settle()
    expect(app.rows("ses").length).toBeGreaterThan(0)
    expect(app.chip.total()).toBe(app.truth())
  })

  test.each([240, 200, 105, 30, 3])("to message %i of 300, older than the loaded ones", async (at) => {
    const app = await open(turns(300))
    app.undo(app.server("ses")[at]!)
    await settle()
    expect(app.chip.total()).toBe(app.truth())
    app.finish(app.add(kiro()), 5)
    expect(app.chip.total()).toBe(app.truth())
  })

  test("to an older message by sending a new prompt", async () => {
    const app = await open(turns(300))
    const to = app.server("ses")[151]!
    const prompt = user()
    app.commitUndo(to)
    app.server("ses").push(prompt)
    app.hearUndo(to, "ses", [prompt])
    await settle()
    expect(app.chip.total()).toBe(app.truth())
    app.reload("ses")
    app.finish(app.add(kiro()), 5)
    await settle()
    expect(app.chip.total()).toBe(app.truth())
  })

  describe("shows no credits of undone answers", () => {
    /** A long session, scrolled up beyond the rows that were loaded at first. */
    const scrolled = async () => {
      const app = await open(turns(300))
      for (let i = 0; i < 4; i++) app.scroll()
      await settle()
      return app
    }

    test.each([true, false])("while the older ones are read again (event in the same batch: %s)", async (batched) => {
      const app = await scrolled()
      app.control.batched = batched
      app.control.hold = true
      const from = app.chip.shown.length
      app.undo(app.server("ses")[230]!)
      expect(app.rows("ses").length).toBeGreaterThan(0)
      app.add(user())
      await settle()
      expect(app.chip.text()).toBeNull()
      app.control.hold = false
      await app.release()
      if (batched) expect(new Set(app.chip.shown.slice(from))).toEqual(new Set([null, `${app.truth()} credits`]))
      expect(app.chip.total()).toBe(app.truth())
    })

    test("after that reading failed", async () => {
      const app = await scrolled()
      app.control.down = true
      app.undo(app.server("ses")[230]!)
      await settle()
      expect(app.chip.total()).toBe(spent(app.rows("ses")))
    })

    test("and counts everything when the host loads the former first row again", async () => {
      const app = await open(turns(300))
      // A gap in which the server lost rows to an undo leaves the first loaded row older than the next boundary.
      app.undo(app.server("ses")[285]!)
      await settle()
      app.server("ses").push(...turns(30))
      app.reload("ses")
      await settle()
      while (app.rows("ses").length < 60) app.scroll()
      app.evict()
      const to = app.server("ses")[300]!
      app.commitUndo(to)
      app.hearUndo(to)
      app.reload("ses")
      await settle()
      expect(app.chip.total()).toBe(app.truth())
    })

    test("that a reading had passed when the old first row was loaded again", async () => {
      const app = await open(turns(150))
      app.server("ses").push(...turns(100))
      app.control.hold = true
      app.reload("ses")
      await settle()
      await app.release(1)
      while (app.rows("ses").length < 140) app.scroll()
      await settle()
      app.undo(app.server("ses")[140]!)
      expect(app.chip.total() ?? 0).toBeLessThanOrEqual(app.truth())
      app.control.hold = false
      await app.release()
      expect(app.chip.total()).toBe(app.truth())
    })

    test("when the new prompt is in the list before the undo", async () => {
      const app = await open(turns(300))
      const to = app.server("ses")[151]!
      const prompt = user()
      const from = app.chip.shown.length
      app.commitUndo(to)
      app.add(prompt)
      app.hearUndo(to, "ses", [prompt])
      await settle()
      expect(new Set(app.chip.shown.slice(from).filter((text) => text !== "600 credits"))).toEqual(new Set([null, `${app.truth()} credits`]))
      expect(app.chip.shown.lastIndexOf("600 credits")).toBeLessThan(app.chip.shown.indexOf(null, from))
    })

    test("from a page that was requested before the undo", async () => {
      const app = await setup({ ses: turns(400) })
      app.control.hold = true
      const chip = app.mount("ses")
      app.reload("ses")
      await settle()
      await app.release(1)
      await app.release(1)
      app.undo(app.server("ses")[60]!)
      app.control.down = true
      await app.release()
      expect(chip.total()).toBe(spent(app.rows("ses")))
    })
  })

  test("to the first loaded row, which empties the list until the next prompt", async () => {
    const app = await open(turns(100))
    app.undo(app.server("ses")[80]!)
    await settle()
    expect(app.chip.text()).toBeNull()
    app.add(user())
    await settle()
    expect(app.chip.total()).toBe(app.truth())
  })

  test.each([85, 75, 40])("to message %i of 200 after scrolling up beyond it", async (at) => {
    const app = await open(turns(200))
    while (app.rows("ses")[0]!.id !== app.server("ses")[0]!.id && app.rows("ses").length < 180) app.scroll()
    await settle()
    app.undo(app.server("ses")[at]!)
    await settle()
    expect(app.chip.total()).toBe(app.truth())
  })

  test("to a message that the scan had read before the host loaded it", async () => {
    const app = await setup({ ses: [user(), ...turns(60)] })
    app.control.hold = true
    const chip = app.mount("ses")
    app.reload("ses")
    await settle()
    await app.release(1)
    while (app.scroll()) { /* the host loads everything */ }
    app.control.hold = false
    await app.release()
    expect(chip.total()).toBe(app.truth())
    app.undo(app.server("ses")[1]!)
    await settle()
    expect(app.rows("ses")).toHaveLength(1)
    expect(chip.text()).toBeNull()
  })

  test("everything", async () => {
    const app = await open(turns(100))
    app.undo(app.server("ses")[0]!)
    app.add(user())
    await settle()
    expect(app.chip.text()).toBeNull()
  })

  // The reply can be older than the undo, and the undo can reach the host before or after it.
  test.each([[370, 0], [370, 3], [386, 4], [330, 2], [150, 1], [150, 4], [20, 3], [392, 4]])("to message %i of 400 while request %i of the scan is open", async (at, released) => {
    const app = await setup({ ses: turns(400) })
    app.control.hold = true
    const chip = app.mount("ses")
    app.reload("ses")
    await settle()
    for (let i = 0; i < released; i++) await app.release(1)
    app.undo(app.server("ses")[at]!)
    await app.release()
    app.control.hold = false
    await app.release()
    expect(chip.total()).toBe(app.truth())
  })

  test("twice, the second time while the scan starts over", async () => {
    const app = await open(turns(300))
    app.control.hold = true
    app.undo(app.server("ses")[150]!)
    await settle()
    await app.release(1)
    await app.release(1)
    app.undo(app.server("ses")[1]!)
    app.add(user())
    app.control.hold = false
    await app.release()
    expect(app.chip.text()).toBeNull()
  })

  test("that the host hears of only after the last reply", async () => {
    const app = await setup({ ses: turns(130) })
    app.control.hold = true
    const chip = app.mount("ses")
    app.reload("ses")
    await settle()
    const to = app.server("ses")[70]!
    await app.release(1)
    app.commitUndo(to)
    await app.release(1)
    app.control.hold = false
    await app.release()
    app.hearUndo(to)
    app.reload("ses")
    await settle()
    expect(chip.total()).toBe(app.truth())
  })
})

// The renderer destroys a node when it is removed, so the same one cannot be shown again.
test.each(["sidebar.content", "prompt.footer.status"])("%s gets a new node when it returns and keeps it while the number changes", async (slot) => {
  const app = await setup({ ses: turns(100) })
  const claim = [...app.slots].find((entry) => entry.append === slot)!
  const nodes: Array<FakeNode | null> = []
  cleanups.push(createRoot((dispose) => {
    const view = claim.render({ sessionID: "ses" }) as () => FakeNode | null
    createEffect(() => { nodes.push(view()) })
    return dispose
  }))
  const text = () => {
    const node = nodes.at(-1)!
    return ((slot === "sidebar.content" ? node.children[1] as FakeNode : node).children[0] as () => string)()
  }
  app.reload("ses")
  await settle()
  app.finish(app.add(kiro()), 5)
  expect(nodes).toEqual([null, expect.anything()])
  expect(text()).toBe(`${app.truth()} credits`)

  app.undo(app.server("ses")[40]!)
  await settle()
  expect(nodes).toHaveLength(4)
  expect(nodes[2]).toBeNull()
  expect(nodes[3]).not.toBe(nodes[1])
  expect(text()).toBe(`${app.truth()} credits`)
  app.finish(app.add(kiro()), 5)
  expect(nodes).toHaveLength(4)
  expect(text()).toBe(`${app.truth()} credits`)
})

describe("several sessions", () => {
  test("one slot that switches between sessions and back", async () => {
    const app = await setup({ one: turns(80), two: turns(133) })
    const [session, setSession] = createSignal("one")
    const chip = app.mount(session)
    app.reload("one")
    await settle()
    setSession("two")
    expect(chip.text()).toBeNull()
    app.reload("two")
    await settle()
    expect(chip.total()).toBe(app.truth("two"))
    const before = app.queries.length
    setSession("one")
    expect(chip.total()).toBe(app.truth("one"))
    await settle()
    expect(app.queries).toHaveLength(before)
  })

  test("a session that nobody looks at any more is not read on, and goes on from there later", async () => {
    const app = await setup({ one: turns(400), two: [] })
    app.control.hold = true
    const [session, setSession] = createSignal("one")
    const chip = app.mount(session)
    const box = app.mount(session, "sidebar.content")
    app.reload("one")
    await settle()
    await app.release()
    expect(app.limits()).toEqual([1, PAGE])
    setSession("two")
    app.control.hold = false
    await app.release()
    expect(app.limits()).toEqual([1, PAGE])
    setSession("one")
    expect([chip.text(), box.text()]).toEqual([null, null])
    await settle()
    expect([chip.total(), box.total()]).toEqual([app.truth("one"), app.truth("one")])
    expect(app.limits()).toEqual([1, PAGE, PAGE, PAGE, PAGE])
  })

  test("one of two slots that leaves does not stop the reading", async () => {
    const app = await setup({ ses: turns(400) })
    app.control.hold = true
    const chip = app.mount("ses")
    const box = app.mount("ses", "sidebar.content")
    app.reload("ses")
    await settle()
    box.unmount()
    app.control.hold = false
    await app.release()
    expect(chip.total()).toBe(app.truth())
  })

  test("a switch away and back during a request keeps the one reading", async () => {
    const app = await setup({ one: turns(200), two: [] })
    app.control.hold = true
    const [session, setSession] = createSignal("one")
    const chip = app.mount(session)
    app.reload("one")
    await settle()
    setSession("two")
    setSession("one")
    await settle()
    expect(app.queries).toHaveLength(1)
    app.control.hold = false
    await app.release()
    expect(chip.total()).toBe(app.truth("one"))
    expect(app.limits()).toEqual([1, PAGE, PAGE])
  })

  test("one slot that comes back from a finished session to one whose reading failed", async () => {
    const app = await setup({ one: turns(120), two: turns(80) })
    const [session, setSession] = createSignal("two")
    const chip = app.mount(session)
    app.reload("one")
    app.reload("two")
    await settle()
    app.control.down = true
    setSession("one")
    await settle()
    app.control.down = false
    setSession("two")
    await settle()
    setSession("one")
    await settle()
    expect(chip.total()).toBe(app.truth("one"))
  })

  test("two sessions at once, one of them a subagent's", async () => {
    const app = await setup({ parent: turns(150), child: turns(70) })
    app.setParents({ child: "parent" })
    app.control.hold = true
    const parent = app.mount("parent")
    const child = app.mount("child")
    app.reload("parent")
    app.reload("child")
    await settle()
    expect(app.queries).toHaveLength(2)
    app.control.hold = false
    await app.release()
    expect([parent.total(), child.total()]).toEqual([app.truth("parent"), app.truth("child")])
  })
})

describe("sessions without Kiro", () => {
  const plain = (messages: number) => Array.from({ length: messages }, (_, index) => index % 2 ? foreign() : user())

  test("are not read", async () => {
    const app = await open(plain(400))
    expect(app.queries.map(({ type, limit }) => [type, limit])).toEqual([["assistant", 1], ["model-switched", 200]])
    while (app.rows("ses").length < 200) { app.scroll(); await settle() }
    app.connect()
    await settle()
    expect(app.queries).toHaveLength(2)
    expect(app.chip.shown.every((text) => text === null)).toBe(true)
  })

  test("that used Kiro only in the middle are read", async () => {
    const app = await open([...plain(100), switched("openai", "kiro"), ...turns(30), switched("kiro", "openai"), ...plain(100)])
    expect(app.chip.total()).toBe(app.truth())
    expect(app.queries[1]).toEqual({ sessionID: "ses", type: "model-switched", order: "asc", limit: 200 })
  })

  test("that change to Kiro later, also after a gap", async () => {
    const app = await open(plain(100))
    app.add(switched("openai", "kiro"))
    app.finish(app.add(kiro()), 4)
    expect(app.chip.total()).toBe(4)
    app.server("ses").push(...turns(60))
    app.reload("ses")
    await settle()
    expect(app.chip.total()).toBe(app.truth())
  })
})

test("loaded rows without any answer, and a later gap", async () => {
  const app = await open([...turns(75), ...Array.from({ length: 25 }, user)])
  expect(app.chip.total()).toBe(app.truth())
  app.scroll()
  app.finish(app.add(kiro()), 9)
  await settle()
  expect(app.chip.total()).toBe(app.truth())
  app.server("ses").push(...turns(40))
  app.reload("ses")
  await settle()
  expect(app.chip.total()).toBe(app.truth())
  rising(app.chip.totals())
})

test.each([1, 2, 4])("when request %i fails, the known messages count until a reconnect completes the total", async (failing) => {
  const app = await setup({ ses: turns(300) })
  app.control.hold = true
  const chip = app.mount("ses")
  const box = app.mount("ses", "sidebar.content")
  app.reload("ses")
  await settle()
  for (let i = 1; i < failing - 1; i++) await app.release(1)
  app.control.down = true
  if (failing > 1) await app.release()
  else {
    // The first request is open already, so a new session stands in for one that fails at once.
    app.sessions.other = turns(300)
    const other = app.mount("other")
    app.reload("other")
    await settle()
    expect(other.total()).toBe(spent(app.rows("other")))
    await app.release()
  }
  await settle()
  expect(chip.total()).toBeGreaterThanOrEqual(spent(app.rows("ses")))
  expect(chip.total()).toBeLessThan(app.truth())
  const failed = app.queries.length
  await settle()
  app.add(user())
  await settle()
  expect(app.queries).toHaveLength(failed + 1)
  app.control.down = false
  app.control.hold = false
  app.connect()
  await settle()
  expect([chip.total(), box.total()]).toEqual([app.truth(), app.truth()])
  rising(chip.totals())
})

test("a page that fails otherwise ends the reading, and the next one asks for as much", async () => {
  const app = await setup({ ses: turns(300) })
  app.control.hold = true
  const chip = app.mount("ses")
  app.reload("ses")
  await settle()
  app.control.down = true
  await app.release()
  expect(app.limits()).toEqual([1, 50])
  app.control.down = false
  app.control.hold = false
  app.connect()
  await settle()
  expect(chip.total()).toBe(app.truth())
  expect(app.limits().slice(2, 4)).toEqual([50, 50])
})

test("the number stays live while a failed reading is tried again", async () => {
  const app = await setup({ ses: turns(300) })
  app.control.down = true
  const chip = app.mount("ses")
  app.reload("ses")
  await settle()
  app.control.down = false
  app.control.hold = true
  const answer = app.add(kiro())
  await settle()
  app.finish(answer, 7)
  expect(chip.total()).toBe(spent(app.rows("ses")) + 7 - spent([app.rows("ses").at(-1)!]))
  app.control.hold = false
  await app.release()
  expect(chip.total()).toBe(app.truth())
})

test("after a failure each new row starts one more try, and streaming none", async () => {
  const app = await setup({ ses: turns(300) })
  app.control.down = true
  const chip = app.mount("ses")
  app.reload("ses")
  await settle()
  expect(app.queries).toHaveLength(1)
  app.add(user())
  await settle()
  expect(app.queries).toHaveLength(2)
  const answer = app.add(kiro())
  await settle()
  expect(app.queries).toHaveLength(3)
  for (let i = 0; i < 5; i++) { app.finish(answer, i); await settle() }
  expect(app.queries).toHaveLength(3)
  app.control.down = false
  app.add(user())
  await settle()
  expect(chip.total()).toBe(app.truth())
})

test("a reconnect while a request is about to fail asks again", async () => {
  const app = await setup({ ses: turns(100) })
  let fail!: (error: Error) => void
  app.listMessages.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject }))
  const chip = app.mount("ses")
  app.reload("ses")
  await settle()
  app.connect()
  fail(new Error("fetch failed"))
  await settle()
  expect(chip.total()).toBe(app.truth())
})

describe("a request that never returns", () => {
  const hanging = async (messages: number) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const app = await setup({ ses: turns(messages) })
    const answer = app.listMessages.getMockImplementation()!
    return {
      ...app,
      chip: app.mount("ses"),
      // The client does not react to the signal either.
      hang() { app.listMessages.mockClear().mockImplementation(() => new Promise(() => {})) },
      recover() { app.listMessages.mockClear().mockImplementation(answer) },
      async pass(ms: number) { await vi.advanceTimersByTimeAsync(ms); await settle() },
    }
  }

  test("counts as failed after 30 seconds, and a reconnect completes the total", async () => {
    const app = await hanging(100)
    app.hang()
    app.reload("ses")
    await app.pass(29_999)
    expect(app.chip.text()).toBeNull()
    await app.pass(1)
    expect(app.chip.total()).toBe(spent(app.rows("ses")))
    expect(app.listMessages.mock.calls[0]![1]!.signal!.aborted).toBe(true)
    await app.pass(120_000)
    expect(app.listMessages).toHaveBeenCalledOnce()
    app.recover()
    app.connect()
    await settle()
    expect(app.chip.total()).toBe(app.truth())
    expect(vi.getTimerCount()).toBe(0)
  })

  test("during a later reading keeps the last total until then", async () => {
    const app = await hanging(120)
    app.reload("ses")
    await settle()
    const last = app.truth()
    expect(app.chip.total()).toBe(last)
    app.server("ses").push(...turns(130))
    app.hang()
    app.reload("ses")
    await app.pass(29_999)
    expect(app.chip.total()).toBe(last)
    await app.pass(1)
    expect(app.chip.total()).toBe(spent(app.server("ses").slice(0, 100)) + spent(app.rows("ses")))
    app.recover()
    app.connect()
    await app.pass(30_000)
    expect(app.chip.total()).toBe(app.truth())
  })

  test("lets a trigger that arrived meanwhile run then", async () => {
    const app = await hanging(100)
    app.hang()
    app.reload("ses")
    await app.pass(10_000)
    app.recover()
    app.connect()
    await app.pass(10_000)
    expect(app.listMessages).not.toHaveBeenCalled()
    await app.pass(10_000)
    expect(app.chip.total()).toBe(app.truth())
  })

  /** Pages above this many messages never arrive. */
  const slow = (app: Awaited<ReturnType<typeof hanging>>, most: number) => {
    const answer = app.listMessages.getMockImplementation()!
    app.listMessages.mockImplementation((input, options) =>
      ((input as Query).limit ?? 0) > most ? new Promise(() => {}) : answer(input, options))
    return () => app.listMessages.mock.calls.map(([input]) => (input as Query).limit)
  }

  test("asks for smaller pages at once, with the loaded total from the first failure on", async () => {
    const app = await hanging(100)
    const limits = slow(app, 12)
    app.reload("ses")
    await app.pass(29_999)
    expect(app.chip.text()).toBeNull()
    await app.pass(1)
    expect(app.chip.total()).toBe(spent([app.server("ses")[1]!, ...app.rows("ses")]))
    await app.pass(30_000)
    expect(app.chip.total()).toBe(app.truth())
    expect(limits()).toEqual([1, 50, 25, 12, 12, 12, 12])
    rising(app.chip.totals())

    app.recover()
    app.server("ses").push(...turns(60))
    app.reload("ses")
    await settle()
    expect(app.chip.total()).toBe(app.truth())
    expect(new Set(limits())).toEqual(new Set([50]))
  })

  /** A complete reading of 120 messages, a gap, and one smaller page before the connection breaks. */
  const interrupted = async (missedUndo?: number) => {
    const app = await hanging(120)
    app.reload("ses")
    await settle()
    if (missedUndo !== undefined) app.server("ses").splice(missedUndo)
    app.server("ses").push(...turns(200))
    let pages = 0
    const answer = app.listMessages.getMockImplementation()!
    app.listMessages.mockImplementation((input, options) => {
      if ((input as Query).limit === 50) return new Promise(() => {})
      return ++pages > 1 ? Promise.reject(new Error("fetch failed")) : answer(input, options)
    })
    app.reload("ses")
    await app.pass(30_000)
    expect(pages).toBe(2)
    return { ...app, known: () => app.chip.total()! - spent(app.rows("ses")) }
  }

  test("keeps what a smaller page has not read again", async () => {
    const app = await interrupted()
    expect(app.known()).toBe(spent(app.server("ses").slice(0, 100)))
  })

  test("drops what an undo removed that the host never heard of, once a page is past it", async () => {
    const app = await interrupted(40)
    expect(app.known()).toBe(spent(app.server("ses").slice(0, 52)))
  })

  test("gives up after pages of three messages", async () => {
    const app = await hanging(100)
    const limits = slow(app, 1)
    app.reload("ses")
    await app.pass(600_000)
    expect(limits()).toEqual([1, 50, 25, 12, 6, 3])
    expect(app.chip.total()).toBe(spent([app.server("ses")[1]!, ...app.rows("ses")]))
    expect(vi.getTimerCount()).toBe(0)
    app.connect()
    await app.pass(600_000)
    expect(limits()).toEqual([1, 50, 25, 12, 6, 3, 3])
  })

  test("leaves nothing behind after disposal", async () => {
    const app = await hanging(100)
    app.hang()
    app.reload("ses")
    await settle()
    expect(vi.getTimerCount()).toBe(1)
    await cleanups[0]!()
    await settle()
    expect(vi.getTimerCount()).toBe(0)
    await app.pass(60_000)
    expect(app.listMessages).toHaveBeenCalledOnce()
    expect(app.chip.totals()).toEqual([])
  })
})

test("a host whose client has no message list shows the loaded messages, as before", async () => {
  const app = await setup({ ses: turns(100) })
  Object.assign(app.context.client, { message: undefined })
  const again = await app.setup()
  cleanups.push(again)
  const claim = [...app.slots].filter((entry) => entry.append === "prompt.footer.status").at(-1)!
  app.slots.clear()
  app.slots.add(claim)
  const chip = app.mount("ses")
  app.reload("ses")
  await settle()
  expect(chip.total()).toBe(spent(app.rows("ses")))
  expect(app.queries).toHaveLength(0)
})

test("a host that answers without a cursor shows the messages known so far", async () => {
  const app = await setup({ ses: turns(100) })
  const reply = app.listMessages.getMockImplementation()!
  app.listMessages.mockImplementation(async (input) => ({ ...await reply(input) as object, cursor: {} }))
  const chip = app.mount("ses")
  app.reload("ses")
  await settle()
  expect(chip.total()).toBe(spent([app.server("ses")[1]!, ...app.rows("ses")]))
  expect(app.queries).toHaveLength(1)
})

test("disposal aborts the open request and starts no other", async () => {
  const app = await setup({ ses: turns(300) })
  app.control.hold = true
  const chip = app.mount("ses")
  app.reload("ses")
  await settle()
  await cleanups[0]!()
  const [, options] = app.listMessages.mock.calls[0]!
  expect(options!.signal!.aborted).toBe(true)
  await settle()
  app.connect()
  app.scroll()
  await settle()
  expect(app.queries).toHaveLength(1)
  expect(chip.totals()).toEqual([])
  expect(app.listeners.size).toBe(0)
})

test("any order of events ends with the true total, which only an undo lowers", async () => {
  let seed = 1
  const random = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below
  for (let round = 0; round < 150; round++) {
    const app = await setup({ ses: turns(1 + random(260)), other: [] })
    const [session, setSession] = createSignal("ses")
    let followed = true
    let unwanted = 0
    const reply = app.listMessages.getMockImplementation()!
    app.listMessages.mockImplementation((input, options) => {
      if (!followed) unwanted++
      return reply(input, options)
    })
    app.control.hold = true
    const chip = app.mount(session)
    app.reload("ses")
    let steady = true
    // Where the shown numbers start that no undone answer may be part of.
    let since: number | undefined
    for (let step = 0; step < 14; step++) {
      const action = random(12)
      if (action === 0) app.scroll()
      else if (action === 1) app.finish(app.add(kiro()), 1 + random(9))
      else if (action === 2) app.add(user())
      else if (action === 3) { app.server("ses").push(...turns(random(90))); app.reload("ses") }
      else if (action === 4 && app.server("ses").length > 2) {
        const to = app.server("ses")[1 + random(app.server("ses").length - 1)]!
        steady = false
        if (random(4)) {
          since = chip.shown.length
          app.undo(to)
        } else {
          since = undefined
          app.commitUndo(to)
          app.reload("ses")
        }
        if (app.rows("ses").length === 0) app.add(user())
      } else if (action === 5) { app.evict(); app.reload("ses") }
      else if (action === 6) app.connect()
      else if (action === 7) {
        setSession("other")
        followed = false
      } else if (action === 8) {
        followed = true
        setSession("ses")
      } else if (action === 9) {
        app.control.down = !app.control.down
        steady = false
      } else await app.release(1)
      if (random(2)) await settle()
      if (since !== undefined) {
        const highest = Math.max(chip.total() ?? 0, ...chip.shown.slice(since).map((text) => Number(text?.split(" ")[0]!.replaceAll(",", "") ?? 0)))
        expect(highest, `round ${round}, step ${step}`).toBeLessThanOrEqual(app.truth())
      }
    }
    followed = true
    setSession("ses")
    app.control.hold = false
    app.control.down = false
    await app.release()
    app.connect()
    await settle()
    expect(chip.total() ?? 0, `round ${round}`).toBe(app.truth())
    expect(unwanted, `round ${round}: requests while nobody follows the session`).toBe(0)
    if (steady) rising(chip.totals())
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  }
}, 60_000)
