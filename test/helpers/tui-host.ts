import type { Plugin } from "@opencode/plugin/tui"
import { createSignal } from "solid-js"
import { vi } from "vitest"
import type { LogoutLocation } from "../../src/tui/logout"

type Handler = (event: { type: string; data: unknown; location?: LogoutLocation }) => void

/** TUI host fake: reactive location, one event emitter and answerable RPC status queries. */
export function createTuiHost(initial?: LogoutLocation) {
  const [location, setLocation] = createSignal<LogoutLocation | undefined>(initial)
  const listeners = new Set<{ type: string; handler: Handler }>()
  const show = vi.fn()
  const signals: AbortSignal[] = []
  const status = vi.fn(async (_id: string, _location?: LogoutLocation): Promise<unknown> => null)
  const emit = (type: string, data: unknown, from?: LogoutLocation) => {
    for (const entry of [...listeners]) if (entry.type === type) entry.handler({ type, data, location: from })
  }
  const context = {
    get location() { return location() },
    data: { on: (type: string, handler: Handler) => {
      const entry = { type, handler }
      listeners.add(entry)
      return () => { listeners.delete(entry) }
    } },
    client: { rpc: ({ id }: { id: string }) => ({
      status: (_input: object, options: { location?: LogoutLocation; signal: AbortSignal }) => {
        signals.push(options.signal)
        return status(id, options.location)
      },
    }) },
    ui: { slot: () => () => {}, toast: { show } },
  }
  return {
    context: context as unknown as Plugin.Context, emit, listeners, setLocation, show, signals, status,
    engine: (data: unknown, from?: LogoutLocation) => emit("rpc.kiro.engine.changed", data, from),
    startup: (waiting: boolean, from?: LogoutLocation) => emit("rpc.kiro.startup.changed", { waiting }, from),
    connect: () => { emit("server.connected", {}) },
    async setup() {
      const { default: plugin } = await import("../../src/tui")
      const cleanup = await plugin.setup(context as unknown as Plugin.Context)
      return async () => { await cleanup?.() }
    },
  }
}

export const flush = async () => { for (let i = 0; i < 15; i++) await Promise.resolve() }
