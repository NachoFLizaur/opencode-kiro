import type { Plugin } from "@opencode/plugin/tui"
import { createSignal } from "solid-js"
import { vi } from "vitest"
import type { LogoutLocation } from "../../src/tui/logout"

type Handler = (event: { type: string; data: unknown; location?: LogoutLocation }) => void

interface Claim { append?: string; render(input: object): () => unknown }

/** TUI host fake: reactive location, session status, family and loaded messages, one event emitter and answerable RPC and message calls. */
export function createTuiHost(initial?: LogoutLocation) {
  const [location, setLocation] = createSignal<LogoutLocation | undefined>(initial)
  const [running, setRunning] = createSignal<readonly string[]>([])
  const [parents, setParents] = createSignal<Readonly<Record<string, string>>>({})
  const root = (sessionID: string): string => parents()[sessionID] ? root(parents()[sessionID]!) : sessionID
  const [loaded, setLoaded] = createSignal<Readonly<Record<string, readonly object[]>>>({})
  // The host changes a session's list in place, so an array read earlier shows the newer rows too.
  const lists: Record<string, object[]> = {}
  const list = (sessionID: string) => {
    const rows = lists[sessionID] ??= []
    rows.splice(0, rows.length, ...loaded()[sessionID] ?? [])
    return rows
  }
  const listMessages = vi.fn(async (_input: object, _options?: { signal?: AbortSignal }): Promise<unknown> => ({ data: [], cursor: {} }))
  const slots = new Set<Claim>()
  const listeners = new Set<{ type: string; handler: Handler }>()
  const show = vi.fn()
  const signals: AbortSignal[] = []
  const status = vi.fn(async (_id: string, _location?: LogoutLocation): Promise<unknown> => null)
  const shown = vi.fn(async (_id: string, _location?: LogoutLocation): Promise<unknown> => ({}))
  const emit = (type: string, data: unknown, from?: LogoutLocation) => {
    for (const entry of [...listeners]) if (entry.type === type) entry.handler({ type, data, location: from })
  }
  const context = {
    get location() { return location() },
    data: {
      on: (type: string, handler: Handler) => {
        const entry = { type, handler }
        listeners.add(entry)
        return () => { listeners.delete(entry) }
      },
      session: {
        root,
        status: (sessionID: string) => running().includes(sessionID) ? "running" : "idle",
        message: { list },
      },
    },
    client: { message: { list: listMessages }, rpc: ({ id }: { id: string }) => ({
      status: (_input: object, options: { location?: LogoutLocation; signal: AbortSignal }) => {
        signals.push(options.signal)
        return status(id, options.location)
      },
      shown: (input: { id: string }, options: { location?: LogoutLocation; signal: AbortSignal }) => {
        signals.push(options.signal)
        return shown(input.id, options.location)
      },
    }) },
    ui: { slot: (claim: Claim) => { slots.add(claim); return () => { slots.delete(claim) } }, toast: { show } },
  }
  return {
    context: context as unknown as Plugin.Context, emit, listeners, listMessages, loaded, setLoaded, setLocation, setParents, setRunning, show, shown, signals, slots, status,
    engine: (data: unknown, from?: LogoutLocation) => emit("rpc.kiro.engine.changed", data, from),
    startup: (waiting: boolean, from?: LogoutLocation) => emit("rpc.kiro.startup.changed", { waiting }, from),
    stalls: (stalls: unknown, from?: LogoutLocation) => emit("rpc.kiro.stall.changed", { stalls }, from),
    connect: () => { emit("server.connected", {}) },
    async setup() {
      const { default: plugin } = await import("../../src/tui")
      const cleanup = await plugin.setup(context as unknown as Plugin.Context)
      return async () => { await cleanup?.() }
    },
  }
}

export const flush = async () => { for (let i = 0; i < 15; i++) await Promise.resolve() }
