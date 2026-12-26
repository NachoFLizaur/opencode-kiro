import type { Plugin } from "@opencode/plugin"
import { createRoot } from "solid-js"
import { expect, test, vi } from "vitest"
import { STALL_RPC } from "../src/stall-rpc"
import { flush, setupServer } from "./helpers/server-harness"
import { createTuiHost } from "./helpers/tui-host"

const onStall = vi.hoisted(() => vi.fn((_listener: (event: unknown) => unknown) => () => {}))

// Node resolves solid-js to its server build, where effects never run.
vi.mock("solid-js", () => vi.importActual("solid-js/dist/solid.js"))
vi.mock("@opentui/solid", () => ({
  createElement: () => ({}), setProp: () => {}, insertNode: () => {}, insert: () => {},
}))
vi.mock("kiro-acp-ai-provider", () => ({
  createKiroAcp: vi.fn(() => ({ onStall, shutdown: async () => {} })),
  listModels: vi.fn(async () => []), verifyAuthAsync: vi.fn(), isKiroNotLoggedInError: vi.fn(),
}))

test("a stall reaches the TUI line of its session and the TUI's confirmation reaches the SDK", async () => {
  const project = { directory: "/project" }
  const host = createTuiHost(project)
  const handlers = new Map<string, Record<string, (input: unknown) => Promise<unknown>>>()
  host.status.mockImplementation((id) => handlers.get(id)!.status!({}))
  host.shown.mockImplementation((id) => handlers.get(STALL_RPC.id)!.shown!({ id }))
  const rpc = {
    async register(definition: { id: string }, implementation: Record<string, (input: unknown) => Promise<unknown>>) {
      handlers.set(definition.id, implementation)
      return { dispose: async () => {}, events: { emit: async (name: string, data: unknown) => {
        host.emit(`rpc.${definition.id}.${name}`, data, project)
      } } }
    },
  } as unknown as Plugin.Context["rpc"]
  const server = await setupServer({}, "/project", rpc)
  const dispose = await host.setup()
  host.setRunning(["ses_a", "ses_b"])
  const claim = [...host.slots].find((slot) => slot.append === "session.composer.top")!
  const [line, unmount] = createRoot((unmount) => [claim.render({ sessionID: "ses_a" }), unmount] as const)
  await server.sdk({ cwd: "/project" })
  const listener = onStall.mock.calls[0]![0]
  expect(await listener({ id: "1", sessionId: "ses_a", state: "start", notice: "notice", since: 0 })).toBe(true)
  expect(line()).not.toBeNull()
  await server.cleanup()
  await flush()
  expect(line()).toBeNull()
  unmount()
  await dispose()
})
