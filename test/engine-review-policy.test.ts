import { createKiroAcp, listModels, type KiroACPProvider } from "kiro-acp-ai-provider"
import { beforeEach, expect, test, vi } from "vitest"
import type { Plugin } from "@opencode/plugin"
import { createRetryGuard } from "../src/server/retry"
import { createDiscover, type DiscoveryState } from "../src/server/discovery"
import { flush, setupServer } from "./helpers/server-harness"

vi.mock("kiro-acp-ai-provider", () => ({ createKiroAcp: vi.fn(), listModels: vi.fn() }))
beforeEach(() => {
  vi.mocked(createKiroAcp).mockReset().mockReturnValue({ shutdown: vi.fn(async () => {}) } as unknown as KiroACPProvider)
  vi.mocked(listModels).mockReset().mockResolvedValue([])
})

const unavailable = "No supported Kiro engine: v3: unsupported flag; v2: no v2 engine"
test.each([
  "Kiro did not activate the configured agent mode: foreign tool permission requested",
  "Kiro ACP request failed: Kiro did not activate the configured agent mode: foreign tool permission requested",
  "Session recovery limit exceeded after two unsafe sessions",
  "Kiro ACP request failed: Session recovery limit exceeded after two unsafe sessions; restart required",
  "Session recovery limit exceeded after another unsafe response",
])("terminal unsafe-session errors stop an enabled host retry: %s", async (message) => {
  const matcher = vi.fn(() => false)
  const input = { error: { type: "error", message }, decision: { retry: true, delay: 50 } }
  await createRetryGuard({ loadMatcher: async () => matcher }).decide(input)
  expect(input.decision).toEqual({ retry: false })
  expect(matcher).not.toHaveBeenCalled()
})

test("neither supported engine is a non-retryable refusal", async () => {
  const loadMatcher = vi.fn(async () => () => false)
  const input = { error: { type: "error", message: unavailable }, decision: { retry: true, delay: 50 } }
  await createRetryGuard({ loadMatcher }).decide(input)
  expect(input.decision).toEqual({ retry: false })
  expect(loadMatcher).not.toHaveBeenCalled()
})

test.each(["startup check incomplete", "session tools readiness timed out", "session tools were not observed", "session load incomplete", "unknown session", "unrecognized future cause"])(
  "pre-send or unclassified cause preserves the host retry decision: %s", async (cause) => {
    const decision = { retry: true as const, delay: 50 }
    const input = { error: { type: "error", message: `Kiro did not activate the configured agent mode: ${cause}` }, decision }
    await createRetryGuard({ loadMatcher: async () => () => false }).decide(input)
    expect(input.decision).toBe(decision)
  },
)

test.each(["session mode mismatch", "config mode mismatch", "inline agent not found", "agent mode changed", "foreign tool tag", "own bridge tags missing"])(
  "real policy cause stops retries: %s", async (cause) => {
    const input = { error: { type: "error", message: `Kiro did not activate the configured agent mode: ${cause}` }, decision: { retry: true, delay: 50 } }
    await createRetryGuard({ loadMatcher: async () => () => false }).decide(input)
    expect(input.decision).toEqual({ retry: false })
  },
)

test("an unclassified legacy mode error is not assumed to be a permanent policy refusal", async () => {
  const decision = { retry: true as const, delay: 50 }
  const input = { error: { type: "error", message: "Kiro did not activate the configured agent mode" }, decision }
  await createRetryGuard({ loadMatcher: async () => () => false }).decide(input)
  expect(input.decision).toBe(decision)
})

test.each(["Kiro v3 unavailable: missing agent", "Kiro v2 unavailable: unsupported engine", unavailable])(
  "discovery does not restart the CLI for a refusal: %s", async (message) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
    vi.spyOn(console, "error").mockImplementation(() => {})
    vi.mocked(listModels).mockRejectedValue(new Error(message))
    const reload = vi.fn(async () => {})
    const state: DiscoveryState = { cwd: "/project", options: { agent: "opencode", engine: "v3", discover: true, mcpTimeout: 45 },
      generation: 0, snapshot: undefined, inflight: undefined, probeTimer: undefined, retryTimer: undefined }
    const discover = createDiscover({ provider: { reload }, integration: { connection: { active: async () => ({}) } } } as unknown as Plugin.Context, state)
    await discover("setup")
    await vi.advanceTimersByTimeAsync(100_000)
    await flush()
    expect(listModels).toHaveBeenCalledOnce()
    expect(reload).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  },
)

test.each(["V3", "", 3, null, undefined])("a present invalid engine %s produces one diagnostic per setup", async (engine) => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {})
  const server = await setupServer({ engine, discover: false })
  server.credentialChanged()
  await flush()
  const warnings = log.mock.calls.filter(([message]) => String(message).includes("invalid engine option"))
  expect(warnings).toHaveLength(1)
  expect(warnings[0][0]).toContain('expected "v2" or "v3"')
})
