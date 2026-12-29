import type { Plugin } from "@opencode/plugin"
import { ACPClient, listModels } from "kiro-acp-ai-provider"
import { afterEach, expect, test, vi } from "vitest"
import { createDiscover, type DiscoveryState } from "../src/server/discovery"

vi.mock("kiro-acp-ai-provider", () => ({ ACPClient: vi.fn(), listModels: vi.fn() }))
afterEach(() => vi.restoreAllMocks())

test("a startup completed after generation invalidation cannot announce an engine", async () => {
  let started!: (value: { agentInfo: { name: string; version: string }; agentCapabilities: object }) => void
  const start = new Promise((resolve) => { started = resolve })
  const stop = vi.fn(async () => {})
  vi.mocked(ACPClient).mockImplementation(function () { return {
    start: () => start, stop, getEngineStatus: () => ({ ready: true, engine: "v3", selection: "default" }),
  } as unknown as ACPClient })
  vi.mocked(listModels).mockResolvedValue([])
  const reportEngine = vi.fn()
  const reload = vi.fn(async () => {})
  const state: DiscoveryState = { cwd: "/project", options: { agent: "opencode", discover: true, mcpTimeout: 45 },
    generation: 0, snapshot: undefined, inflight: undefined, probeTimer: undefined, retryTimer: undefined, reportEngine }
  const discover = createDiscover({ provider: { reload }, integration: { connection: { active: async () => ({}) } } } as unknown as Plugin.Context, state)
  const pending = discover("setup")
  await vi.waitFor(() => expect(ACPClient).toHaveBeenCalledOnce())
  state.generation++
  started({ agentInfo: { name: "fake", version: "1" }, agentCapabilities: {} })
  await pending
  expect(stop).toHaveBeenCalledOnce()
  expect(listModels).not.toHaveBeenCalled()
  expect(reportEngine).not.toHaveBeenCalled()
  expect(reload).not.toHaveBeenCalled()
})
