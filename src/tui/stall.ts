import type { Plugin } from "@opencode/plugin/tui"
import { createEffect, createMemo, createRoot, createSignal, on, onCleanup } from "solid-js"
import { STALL_RPC } from "../stall-rpc.js"

const RETRY_MS = 2_000
const MAX_RETRIES = 30

interface Stall {
  readonly id: string
  readonly sessionID: string
  readonly notice: string
}

function isStall(value: unknown): value is Stall {
  const stall = value as Partial<Record<keyof Stall, unknown>> | null | undefined
  return typeof stall?.id === "string" && typeof stall.sessionID === "string" &&
    typeof stall.notice === "string" && stall.notice !== ""
}

function readStalls(value: unknown): Stall[] | undefined {
  const stalls = (value as { stalls?: unknown } | null | undefined)?.stalls
  return Array.isArray(stalls) ? stalls.filter(isStall) : undefined
}

/**
 * Follow the open stalls of every location. A stall is confirmed once to its server half if a session of its
 * family was opened in this TUI, so sessions of other clients keep their transcript block.
 */
export function watchStalls(context: Plugin.Context) {
  const rpc = context.client.rpc(STALL_RPC)
  const abort = new AbortController()
  // Clients address locations by directory alone.
  const active = () => context.location?.directory
  const [open, setOpen] = createSignal<ReadonlyMap<string, readonly Stall[]>>(new Map())
  const [opened, setOpened] = createSignal<ReadonlySet<string>>(new Set())
  const confirmed = new Set<string>()
  const root = (sessionID: string) => context.data.session.root(sessionID) ?? sessionID
  // Events and queries take turns, so a reply counts only if nothing newer happened at its location.
  const turns = new Map<string, number>()
  let turn = 0
  let retry: ReturnType<typeof setTimeout> | undefined
  const call = (directory: string) => ({ location: { directory }, signal: abort.signal })
  const accept = (directory: string, stalls: readonly Stall[]) => {
    setOpen(new Map(open()).set(directory, stalls))
  }
  const confirm = (): void => {
    const roots = new Set([...opened()].map(root))
    for (const [directory, stalls] of open()) for (const { id, sessionID } of stalls) {
      if (confirmed.has(id) || !roots.has(root(sessionID))) continue
      confirmed.add(id)
      void rpc.shown({ id }, call(directory)).catch(() => {})
    }
  }
  const query = (retries = 0): void => {
    clearTimeout(retry)
    const directory = active()
    if (!directory) return
    const current = ++turn
    turns.set(directory, current)
    void rpc.status({}, call(directory)).then((value) => {
      const stalls = readStalls(value)
      if (stalls && turns.get(directory) === current) accept(directory, stalls)
    }, (error: unknown) => {
      if (turns.get(directory) !== current) return
      // Without the RPC the server has no open stalls. Any other failure says nothing about them.
      if ((error as { type?: unknown } | null | undefined)?.type === "rpc.unavailable") accept(directory, [])
      else if (directory !== active()) return
      else if (retries < MAX_RETRIES) retry = setTimeout(query, RETRY_MS, retries + 1)
      else accept(directory, [])
    }).catch(() => {})
  }
  const dispose = createRoot((dispose) => {
    onCleanup(() => { clearTimeout(retry); turns.clear(); abort.abort() })
    onCleanup(context.data.on(`rpc.${STALL_RPC.id}.changed`, (event) => {
      const directory = event.location?.directory
      const stalls = readStalls(event.data)
      if (!directory || !stalls) return
      if (directory === active()) clearTimeout(retry)
      turns.set(directory, ++turn)
      accept(directory, stalls)
    }))
    onCleanup(context.data.on("server.connected", () => {
      turns.clear()
      setOpen(new Map([...open()].filter(([directory]) => directory === active())))
      query()
    }))
    createEffect(on(createMemo(active), () => query()))
    createEffect(confirm)
    return dispose
  })
  return {
    /**
     * Notice of the newest stall of the session on screen, which counts as opened from then on. A stopped
     * session has none, even if the end of the stall was missed.
     */
    follow(sessionID: () => string): () => string | undefined {
      createEffect(() => {
        const id = sessionID()
        setOpened((before) => before.has(id) ? before : new Set([...before, id]))
      })
      return () => {
        const id = sessionID()
        if (context.data.session.status(id) !== "running") return undefined
        return [...open().values()].flat().findLast((stall) => stall.sessionID === id)?.notice
      }
    },
    dispose,
  }
}
