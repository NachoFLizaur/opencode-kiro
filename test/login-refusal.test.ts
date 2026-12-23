import { listModels } from "kiro-acp-ai-provider"
import { afterEach, expect, test, vi } from "vitest"
import { createRetryGuard, isNotLoggedInMessage, type RetryInput } from "../src/server/retry"
import { LOGGED_OUT_MESSAGES } from "./helpers/login-messages"
import { setupServer } from "./helpers/server-harness"

vi.mock("kiro-acp-ai-provider", () => ({ createKiroAcp: vi.fn(), listModels: vi.fn() }))

afterEach(() => vi.restoreAllMocks())

test.each(LOGGED_OUT_MESSAGES)("stable login text is recognized as a string and host error: %s", (message) => {
  expect(isNotLoggedInMessage(message)).toBe(true)
  expect(isNotLoggedInMessage({ type: "unknown", message })).toBe(true)
})

test.each(LOGGED_OUT_MESSAGES)("login text refuses retries even when SDK classification is false or unavailable: %s", async (message) => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  for (const mode of ["false", "throw", "import failure"]) {
    const loadMatcher = async () => {
      if (mode === "import failure") throw new Error("SDK import unavailable")
      return () => { if (mode === "throw") throw new Error("SDK classification unavailable"); return false }
    }
    const input: RetryInput = { error: { type: "unknown", message }, decision: { retry: true, delay: 1_000 } }
    await createRetryGuard({ loadMatcher }).decide(input)
    expect(input.decision).toEqual({ retry: false })
  }
})

test("the SDK's own login text in an error is recognized", () => {
  expect(isNotLoggedInMessage("Authentication required. Not logged in.")).toBe(true)
  expect(isNotLoggedInMessage("Kiro stopped\n\nkiro-cli stderr:\nNot logged in")).toBe(true)
})

test("a waiting message is not failed by another tool's login text", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
  vi.spyOn(console, "error").mockImplementation(() => {})
  vi.mocked(listModels).mockRejectedValueOnce(new Error("Recent stderr: gh: not logged in to github.com"))
    .mockResolvedValue([])
  await setupServer({ engine: "v3" })
  expect(listModels).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(5_000)
  expect(listModels).toHaveBeenCalledTimes(2)
})

test.each([
  "gh: not logged in to github.com", "Not logged in to the package registry",
  "npm notice you are not logged in to the registry", "You are not logged in to any GitHub hosts.",
  "Request initialize timed out. Recent stderr: gh: not logged in to github.com",
  "error: Not logged in to registry.npmjs.org",
  "Request initialize timed out. Recent stderr: npm notice you are not logged in to the registry",
  "Process exited (code=1)\n\nkiro-cli stderr:\ngh: you are not logged in to github.com",
  "Already logged in", "Not logging in", "Service temporarily unavailable", "Kiro engine is not ready",
])(
  "unrelated text retains the host retry decision: %s", async (message) => {
    expect(isNotLoggedInMessage(message)).toBe(false)
    const decision = { retry: true as const, delay: 1_000 }
    const input: RetryInput = { error: { type: "unknown", message }, decision }
    await createRetryGuard({ loadMatcher: async () => () => false }).decide(input)
    expect(input.decision).toBe(decision)
  },
)
