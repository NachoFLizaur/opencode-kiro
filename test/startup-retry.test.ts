import { expect, test } from "vitest"
import { createRetryGuard, type RetryInput } from "../src/server/retry"

test.each([
  "Kiro did not become ready within 60 seconds; this message was not sent. Check Kiro sign-in and engine availability, then retry.",
  'Kiro model "grok-4.7" is not available for the connected account after discovery.',
  "The Kiro connection selected in OpenCode changed during startup; send this message again.",
  "Kiro startup was cancelled",
  "Kiro startup check failed; this message was not sent: database is locked",
])("a settled local startup refusal is not replayed by host retries: %s", async (message) => {
  const guard = createRetryGuard({ loadMatcher: async () => () => false })
  const input: RetryInput = { error: { type: "unknown", message }, decision: { retry: true, delay: 100 } }
  await guard.decide(input)
  expect(input.decision).toEqual({ retry: false })
})

test.each([
  "No kiro-cli executable on an absolute PATH entry outside the current directory",
  "provider.unknown: No kiro-cli executable on an absolute PATH entry outside the current directory",
  'Unknown model id: "claude-future-9"',
  "Kiro did not activate the configured agent mode: registration notification overflow",
  "System instructions and current query exceed the replay context window",
  "provider.unknown: System instructions and current query exceed the replay context window",
  "Replay context window cannot retain tool call names and truncation markers",
])("a permanent SDK failure is not replayed by host retries: %s", async (message) => {
  const guard = createRetryGuard({ loadMatcher: async () => () => false })
  const input: RetryInput = { error: { type: "unknown", message }, decision: { retry: true, delay: 100 } }
  await guard.decide(input)
  expect(input.decision).toEqual({ retry: false })
})

test.each(["Kiro engine is not ready", "Unknown model capacity", "kiro-cli exited unexpectedly"])(
  "unclassified failures still retain the host retry decision: %s", async (message) => {
    const guard = createRetryGuard({ loadMatcher: async () => () => false })
    const input: RetryInput = { error: { type: "unknown", message }, decision: { retry: true, delay: 100 } }
    await guard.decide(input)
    expect(input.decision).toEqual({ retry: true, delay: 100 })
  },
)
