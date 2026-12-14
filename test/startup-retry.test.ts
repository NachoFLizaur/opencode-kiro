import { expect, test } from "vitest"
import { createRetryGuard, type RetryInput } from "../src/server/retry"

test.each([
  "Kiro did not become ready within 60 seconds; this message was not sent. Check Kiro sign-in and engine availability, then retry.",
  'Kiro model "grok-4.7" is not available for the connected account after discovery.',
  "Kiro account changed during startup; retry this message.",
])("a settled local startup refusal is not replayed by host retries: %s", async (message) => {
  const guard = createRetryGuard({ loadMatcher: async () => () => false })
  const input: RetryInput = { error: { type: "unknown", message }, decision: { retry: true, delay: 100 } }
  await guard.decide(input)
  expect(input.decision).toEqual({ retry: false })
})

test("unclassified readiness failures still retain the host retry decision", async () => {
  const guard = createRetryGuard({ loadMatcher: async () => () => false })
  const input: RetryInput = { error: { type: "unknown", message: "Kiro engine is not ready" }, decision: { retry: true, delay: 100 } }
  await guard.decide(input)
  expect(input.decision).toEqual({ retry: true, delay: 100 })
})
