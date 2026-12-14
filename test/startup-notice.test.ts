import { afterEach, expect, test, vi } from "vitest"
import * as watchers from "../src/tui/engine"

afterEach(() => vi.restoreAllMocks())
const flush = async () => { for (let i = 0; i < 15; i++) await Promise.resolve() }

test("the TUI shows a short startup toast once and then the existing engine line", async () => {
  let changed!: (event: { data: unknown; location?: { directory: string } }) => void
  const show = vi.fn()
  const unsubscribe = vi.fn()
  const watcher = watchers.createStartupWatcher({ location: { directory: "/project" }, ui: { toast: { show } },
    client: { rpc: (definition) => ({
      status: async () => definition.id === "kiro.startup" ? { waiting: false } : { engine: "v3", selection: "default", ready: true },
      events: { on: (_name, handler) => { changed = handler; return unsubscribe } },
    }) } })
  changed({ data: { waiting: true }, location: { directory: "/other" } })
  expect(show).not.toHaveBeenCalled()
  changed({ data: { waiting: true }, location: { directory: "/project" } })
  changed({ data: { waiting: true }, location: { directory: "/project" } })
  expect(show).toHaveBeenCalledExactlyOnceWith({ title: "Kiro", message: "Kiro is starting…", variant: "info", duration: 3_000 })
  await flush()
  expect(show).toHaveBeenCalledOnce()
  changed({ data: { waiting: false }, location: { directory: "/project" } })
  await flush()
  expect(show).toHaveBeenLastCalledWith({ title: "Kiro", message: "Engine v3 (default)", variant: "info", duration: 5_000 })
  watcher.dispose()
  expect(unsubscribe).toHaveBeenCalledOnce()
})

test("disposal and newer startup events suppress a late ready-engine query", async () => {
  let changed!: (event: { data: unknown; location?: { directory: string } }) => void
  let ready!: (value: unknown) => void
  const show = vi.fn()
  const watcher = watchers.createStartupWatcher({ location: { directory: "/project" }, ui: { toast: { show } },
    client: { rpc: (definition) => ({
      status: () => definition.id === "kiro.startup" ? Promise.resolve({ waiting: false }) : new Promise((resolve) => { ready = resolve }),
      events: { on: (_name, handler) => { changed = handler; return () => {} } },
    }) } })
  changed({ data: { waiting: true }, location: { directory: "/project" } })
  changed({ data: { waiting: false }, location: { directory: "/project" } })
  watcher.dispose()
  ready({ engine: "v3", selection: "default", ready: true })
  await flush()
  expect(show).toHaveBeenCalledOnce()
})
