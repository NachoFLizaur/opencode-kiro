// Credits of the messages that OpenCode has not loaded. The host loads the newest messages first
// and older ones on scroll, so each session that a slot shows is read once from its oldest answer
// up to the loaded rows, page by page, keeping only the credits per message ID.
//
// Invariants:
//   - While the row `anchor` is loaded, all answers that are not loaded are in `older` or `tail`,
//     and none of those was undone: an undo removes everything from its boundary to the end.
//     After an undo that takes the anchor away nothing read before is trusted.
//   - `cursor` stays before the last page read, so a later reading repeats that page and replaces
//     `tail`. If the message at the cursor was undone, the page is empty and reading starts over.
//   - The loaded rows win: an older entry whose message is loaded does not count.
import type { Plugin } from "@opencode/plugin/tui"
import { createEffect, createMemo, createRenderEffect, createSignal, on, onCleanup } from "solid-js"
import { addMessageCredits, messageCredits, type CreditPart, type PartCredits, type SessionCredits } from "./credits.js"

const PROVIDER_ID = "kiro"
const PAGE_LIMIT = 50
const MIN_PAGE_LIMIT = 3
const SWITCH_LIMIT = 200
const REQUEST_LIMIT_MS = 30_000
const TIMEOUT = new Error("no answer in time")

type Message = ReturnType<Plugin.Context["data"]["session"]["message"]["list"]>[number]
type Query = Omit<Parameters<Plugin.Context["client"]["message"]["list"]>[0], "sessionID">

interface History {
  older: Map<string, PartCredits>
  tail: Map<string, PartCredits>
  cursor?: string
  // The message at the cursor.
  reached?: string
  anchor?: string
  // Page size, smaller after each page that timed out, until a reading is complete.
  limit: number
  running: boolean
  failed: boolean
  // Trigger of the current reading, and the newest one that arrived since.
  trigger?: string
  queued?: string
  // Shown while a later reading runs, as long as a slot follows the session.
  last: SessionCredits
}

const NONE: SessionCredits = { total: 0, unit: undefined, present: false }

const creditsOf = (message: Message) =>
  message.type === "assistant" ? messageCredits(message.content as ReadonlyArray<CreditPart>) : undefined

function usesKiro(message: Message): boolean {
  const { model, previous } = message as { model?: { providerID?: string }; previous?: { providerID?: string } }
  return model?.providerID === PROVIDER_ID || previous?.providerID === PROVIDER_ID || creditsOf(message) !== undefined
}

function store(entries: Map<string, PartCredits>, messages: readonly Message[]): Map<string, PartCredits> {
  for (const message of messages) {
    const credits = creditsOf(message)
    if (credits) entries.set(message.id, credits)
  }
  return entries
}

/** Complete the credits of the loaded messages with those of the older ones, for every session a slot shows. */
export function trackSessionCredits(context: Plugin.Context) {
  const histories = new Map<string, History>()
  const followers = new Map<string, number>()
  const abort = new AbortController()
  const [version, setVersion] = createSignal(0)
  const [nudges, setNudges] = createSignal(0)
  const rows = (sessionID: string) => context.data.session.message.list(sessionID) ?? []
  const has = (messages: readonly Message[], id: string | undefined) => messages.some((message) => message.id === id)

  const request = async (query: Query & { sessionID: string }) => {
    abort.signal.throwIfAborted()
    const limit = new AbortController()
    const timer = setTimeout(() => limit.abort(TIMEOUT), REQUEST_LIMIT_MS)
    timer.unref()
    const signal = AbortSignal.any([abort.signal, limit.signal])
    // The client may not react to the signal.
    const stopped = new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    })
    try {
      return await Promise.race([context.client.message.list(query, { signal }), stopped])
    } finally {
      clearTimeout(timer)
    }
  }

  // Read a page, again if the host dropped rows meanwhile, as the page may be older than an undo.
  const read = async (sessionID: string, history: History, query: Query) => {
    const { older } = history
    while (followers.has(sessionID)) {
      // The host changes the list in place, so only the IDs stay comparable.
      const before = rows(sessionID)
      const ends = [before[0]?.id, before.at(-1)?.id]
      const page = await request({ sessionID, ...query })
      const loaded = rows(sessionID)
      if (loaded.length === 0 || history.older !== older) return undefined
      if (ends.every((id) => has(loaded, id))) return { ...page, loaded }
    }
  }

  const fail = (sessionID: string, history: History) => {
    history.failed = followers.has(sessionID) && rows(sessionID).length > 0
    setVersion((value) => value + 1)
  }

  // Read on up to the loaded rows. Stops early when no slot follows the session or the host has dropped them all.
  const scan = async (sessionID: string, history: History, emptyAfter?: string): Promise<void> => {
    const complete = (loaded: readonly Message[], tail: readonly Message[] = []) => {
      history.tail = store(new Map(), tail)
      // Rows that the host loaded during the reading can be older than the message at the cursor.
      history.anchor = has(loaded, history.reached) ? history.reached : loaded[0]!.id
      history.failed = false
      history.limit = PAGE_LIMIT
    }
    const advance = (page: { data: readonly Message[]; cursor: { next?: string | null } }) => {
      store(history.older, page.data)
      history.reached = page.data.at(-1)?.id
      // Only a page that ends inside the tail leaves some of it unread.
      const tail = [...history.tail]
      const end = tail.findIndex(([id]) => id === history.reached)
      history.tail = new Map(end < 0 ? [] : tail.slice(end + 1))
      history.cursor = page.cursor.next ?? undefined
      if (!history.cursor) throw new Error("a message page has no cursor")
    }
    if (!history.cursor) {
      history.older = new Map()
      history.tail = new Map()
      history.reached = undefined
      const first = await read(sessionID, history, { type: "assistant", order: "asc", limit: 1 })
      if (!first) return
      const oldest = first.data[0]
      if (!oldest || has(first.loaded, oldest.id)) return complete(first.loaded)
      if (![oldest, ...first.loaded].some(usesKiro)) {
        const switches = await read(sessionID, history, { type: "model-switched", order: "asc", limit: SWITCH_LIMIT })
        if (!switches) return
        if (switches.data.length < SWITCH_LIMIT && ![...switches.data, ...switches.loaded].some(usesKiro)) return complete(switches.loaded)
      }
      advance(first)
    }
    while (history.cursor) {
      const { limit, cursor } = history
      let page
      try {
        page = await read(sessionID, history, { type: "assistant", limit, cursor })
      } catch (error) {
        if (error !== TIMEOUT || limit === MIN_PAGE_LIMIT) throw error
        history.limit = Math.max(MIN_PAGE_LIMIT, Math.floor(limit / 2))
        fail(sessionID, history)
        continue
      }
      if (!page) return
      // Nothing after the cursor: its message was undone, or it is the last answer if that happens there again.
      if (page.data.length === 0 && history.reached !== emptyAfter) {
        history.cursor = undefined
        return scan(sessionID, history, history.reached)
      }
      const met = page.data.findIndex((message) => has(page.loaded, message.id))
      if (met >= 0 || page.data.length < limit) return complete(page.loaded, met < 0 ? page.data : page.data.slice(0, met))
      advance(page)
    }
  }

  const check = (sessionID: string, trigger: string): void => {
    const loaded = rows(sessionID)
    if (abort.signal.aborted || loaded.length === 0) return
    let history = histories.get(sessionID)
    if (!history) {
      history = { older: new Map(), tail: new Map(), limit: PAGE_LIMIT, running: false, failed: false, last: NONE }
      histories.set(sessionID, history)
    }
    const current = history
    if (current.running) {
      if (trigger !== current.trigger) current.queued = trigger
      return
    }
    if (has(loaded, current.anchor)) return
    Object.assign(current, { running: true, anchor: undefined, queued: undefined, trigger })
    void scan(sessionID, current).catch(() => fail(sessionID, current)).then(() => {
      current.running = false
      if (abort.signal.aborted) return
      setVersion((value) => value + 1)
      if (current.queued) check(sessionID, current.queued)
    })
  }

  const unsubscribe = [
    context.data.on("server.connected", () => { setNudges((value) => value + 1) }),
    // The host has cut its list by now.
    context.data.on("session.revert.committed", ({ data: { sessionID } }) => {
      const history = histories.get(sessionID)
      if (!history || has(rows(sessionID), history.anchor)) return
      Object.assign(history, { older: new Map(), tail: new Map(), cursor: undefined, reached: undefined, anchor: undefined, last: NONE, failed: false })
      setNudges((value) => value + 1)
    }),
  ]
  return {
    /**
     * Read the older credits when the session's first or last loaded row changes, its anchor goes or the server
     * reconnects, until nobody follows the session any more.
     */
    follow(session: () => string | undefined): void {
      const sessionID = createMemo(session)
      // Runs before the effect below, which reads only for a session with a follower.
      createRenderEffect(() => {
        const id = sessionID()
        if (!id) return
        followers.set(id, (followers.get(id) ?? 0) + 1)
        onCleanup(() => {
          const left = followers.get(id)! - 1
          if (left > 0) return followers.set(id, left)
          followers.delete(id)
          const history = histories.get(id)
          if (history) Object.assign(history, { last: NONE, failed: false, trigger: undefined })
        })
      })
      const trigger = createMemo(() => {
        const id = sessionID()
        version()
        if (!id) return undefined
        const loaded = rows(id)
        return JSON.stringify([id, nudges(), loaded[0]?.id, loaded.at(-1)?.id, has(loaded, histories.get(id)?.anchor)])
      })
      createEffect(on(trigger, (value) => {
        const id = sessionID()
        if (id && value) check(id, value)
      }))
    },
    /**
     * The session total for the credits of its loaded messages. Nothing until the first complete reading; during
     * a later one the last total stays, unless the host has emptied the list.
     */
    total(sessionID: string, loaded: SessionCredits): SessionCredits {
      version()
      nudges()
      const messages = rows(sessionID)
      const history = histories.get(sessionID)
      if (messages.length === 0) {
        if (history) Object.assign(history, { last: NONE, failed: false })
        return loaded
      }
      if (!history) return NONE
      if (!history.failed && !has(messages, history.anchor)) return history.last
      const ids = new Set(messages.map((message) => message.id))
      const older = [...history.older, ...history.tail].filter(([id]) => !ids.has(id))
        .reduce((sum, [, credits]) => addMessageCredits(sum, credits), NONE)
      return history.last = {
        total: older.total + loaded.total,
        unit: loaded.unit ?? older.unit,
        present: older.present || loaded.present,
      }
    },
    dispose(): void {
      for (const stop of unsubscribe) stop()
      abort.abort()
      histories.clear()
    },
  }
}
