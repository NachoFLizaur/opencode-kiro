import type { KiroACPProvider } from "kiro-acp-ai-provider"
import { ACPClient, createKiroAcp, listModels } from "kiro-acp-ai-provider"
import { beforeEach, expect, test, vi } from "vitest"
import { createRetryGuard } from "../src/server/retry"
import { readEngineStatus } from "../src/server/engine"
import { setupServer } from "./helpers/server-harness"

vi.mock("kiro-acp-ai-provider", () => ({ ACPClient: vi.fn(), createKiroAcp: vi.fn(), listModels: vi.fn() }))

beforeEach(() => {
  vi.mocked(createKiroAcp).mockReset()
  vi.mocked(ACPClient).mockReset()
  vi.mocked(listModels).mockReset().mockResolvedValue([])
})

test.each(["v2", "v3"] as const)("discovery follows resolved %s after prompt-free startup", async (engine) => {
  let ready = false
  const start = vi.fn(async () => { ready = true })
  const stop = vi.fn(async () => {})
  vi.mocked(ACPClient).mockImplementation(function () { return { start, stop,
    getEngineStatus: () => ({ engine, ready, selection: "default", fallbackReason: engine === "v2" ? "unsupported flag" : undefined }),
  } as unknown as ACPClient })
  await setupServer()
  expect(start).toHaveBeenCalledOnce()
  expect(stop).toHaveBeenCalledOnce()
  expect(listModels).toHaveBeenCalledExactlyOnceWith({ cwd: "/project", engine })
})

test("explicit engine wins even without discovery or transformed settings", async () => {
  vi.mocked(createKiroAcp).mockReturnValue({ shutdown: vi.fn() } as unknown as KiroACPProvider)
  const server = await setupServer({ engine: "v3", discover: false })
  await server.sdk({ engine: "v2" })
  expect(createKiroAcp).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ engine: "v3" }))
})

test.each(["Kiro v3 unavailable: inline agent ignored", "Kiro v2 unavailable: no v2 engine"])("refusal is not retried: %s", async (message) => {
  const loadMatcher = vi.fn()
  const input = { error: { type: "error", message }, decision: { retry: true, delay: 1 } }
  await createRetryGuard({ loadMatcher }).decide(input)
  expect(input.decision).toEqual({ retry: false })
  expect(loadMatcher).not.toHaveBeenCalled()
})

test.each([undefined, {}, { ready: false, engine: "v3", selection: "default" }, { ready: true, engine: "v4", selection: "default" }])(
  "does not advertise an absent, unready or malformed status %j", (status) => {
    expect(readEngineStatus({ getClient: () => ({ getEngineStatus: () => status }) } as unknown as KiroACPProvider)).toBeUndefined()
  },
)
