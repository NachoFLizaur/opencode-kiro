import type { Plugin } from "@opencode/plugin"
import { expect, test, vi } from "vitest"
import { createRetryGuard, registerRetryGuard, type RetryDecision, type RetryInput } from "../src/server/retry"

test.each([
  "Kiro did not activate the configured agent mode: session mode mismatch",
  "Kiro ACP request failed: Kiro did not activate the configured agent mode: foreign tool tag",
])("stops retries for the policy message: %s", async (message) => {
  const loadMatcher = vi.fn().mockRejectedValue(new Error("matcher import failed"))
  const guard = createRetryGuard({ loadMatcher })
  for (const decision of [{ retry: true, delay: 1_500 }, { retry: false }] satisfies RetryDecision[]) {
    const input = { error: { type: "error", message }, decision }
    await expect(guard.decide(input)).resolves.toBeUndefined()
    expect(input.decision).toEqual({ retry: false })
  }
  expect(loadMatcher).not.toHaveBeenCalled()
})

test.each(["KiroModeError", "Could not restore the configured agent mode", "Session temporarily unavailable"])(
  "preserves the host retry decision for other session failures: %s",
  async (message) => {
    const matcher = vi.fn(() => false)
    const guard = createRetryGuard({ loadMatcher: async () => matcher })
    const proposed = Object.freeze({ retry: true as const, delay: 4_321 })
    const input = { error: { type: "error", message }, decision: proposed }

    await guard.decide(input)

    expect(input.decision).toBe(proposed)
    expect(matcher).toHaveBeenCalledExactlyOnceWith(input.error)
  },
)

test("registers the policy guard only for Kiro and disposes the hook", async () => {
  const dispose = vi.fn(async () => {})
  let callback: ((input: RetryInput) => Promise<void>) | undefined
  const hook = vi.fn(async (_name: string, cb: (input: RetryInput) => Promise<void>) => {
    callback = cb
    return { dispose }
  })
  const context = { session: { hook } } as unknown as Plugin.Context
  const cleanup = await registerRetryGuard(context, createRetryGuard(), "kiro")
  const input: RetryInput = {
    error: { type: "error", message: "Kiro did not activate the configured agent mode: inline agent not found" },
    decision: { retry: true, delay: 1_500 },
  }

  expect(hook).toHaveBeenCalledExactlyOnceWith("retry", expect.any(Function), { providerID: "kiro" })
  await callback!(input)
  expect(input.decision).toEqual({ retry: false })
  await cleanup()
  expect(dispose).toHaveBeenCalledTimes(1)
})
