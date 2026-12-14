// Retry safety net for not-logged-in failures.
//
// When kiro-cli is logged out, a turn fails with the SDK's not-logged-in
// error. Retrying cannot help until the user logs in again, so the host's
// retry loop would only add delay and repeat the same failure. The host fires
// the `retry` session hook for every failure while attempts remain, with a
// decision it proposes and the plugin may override; this module turns that
// decision into "do not retry" for exactly the not-logged-in errors and leaves
// every other error, and the host's proposal for it, untouched.
//
// Matching: the SDK's `isKiroNotLoggedInError` is consulted first. It checks
// the machine-readable marker (`data.reason`) before the message phrases, and
// it handles the `{ message }` shape the hook receives (the host's error type
// carries `type`, `message` and `status` only, so the marker does not survive
// the boundary and the message branch is the one that fires). When the SDK
// cannot be imported, a local check over the same two phrases is used, so the
// safety net still works. The hook callback never rejects: any failure
// resolves to "leave the decision alone".
//
// The SDK import stays lazy so dist/server.js loads under plain Node without
// touching kiro-acp-ai-provider at module import time.
import type { Plugin } from "@opencode/plugin"

const LOG_PREFIX = "[opencode-kiro]"

// Retain older SDK login guidance alongside the stable CLI phrase checked below.
const NOT_LOGGED_IN_PHRASES: readonly string[] = [
  "Not logged in. Run 'kiro-cli login'",
  "does not appear logged in",
]

const MODE_ERROR_MESSAGE = "Kiro did not activate the configured agent mode"

/** Read the SDK's stable refusal prefix before retry; unrelated failures retain the host decision. */
export function isEngineRefusal(message: string): boolean {
  return message.includes("Kiro v3 unavailable:") || message.includes("Kiro v2 unavailable:") ||
    message.includes("No supported Kiro engine:")
}

const POLICY_CAUSES = new Set([
  "session mode mismatch", "config mode mismatch", "inline agent not found", "agent mode changed",
  "foreign mode selection refused", "malformed mode notification", "malformed config notification",
  "session configuration budget exceeded", "malformed session update", "malformed security notification",
  "malformed own bridge status", "malformed tools notification", "foreign tool tag", "foreign tool permission requested", "unknown tool tag source",
  "own bridge tags missing", "own bridge reported failure", "own bridge disconnected without cancellation",
])

function isStartupRefusal(message: string): boolean {
  return message.startsWith("Kiro did not become ready within 60 seconds; this message was not sent.") ||
    message === "Kiro account changed during startup; retry this message." ||
    (message.startsWith('Kiro model "') && message.endsWith('" is not available for the connected account after discovery.'))
}

function isPolicyRefusal(message: string): boolean {
  // Read the stable SDK budget prefix before retry; exhaustion must not start another host attempt.
  if (message.includes("Session recovery limit exceeded")) return true
  const index = message.indexOf(MODE_ERROR_MESSAGE)
  if (index < 0) return false
  const suffix = message.slice(index + MODE_ERROR_MESSAGE.length).trim()
  return suffix.startsWith(": ") && POLICY_CAUSES.has(suffix.slice(2))
}

/** structural mirror of the host's SessionError.Error (type, message, status) */
export interface RetryError {
  readonly type: string
  readonly message: string
  readonly status?: number
}

/** structural mirror of the host's SessionRetryDecision */
export type RetryDecision = { retry: false } | { retry: true; delay: number }

/** the members of the host's SessionRetry input this module reads and writes */
export interface RetryInput {
  readonly error: RetryError
  decision: RetryDecision
}

export type NotLoggedInMatcher = (value: unknown) => boolean

export interface RetryGuardDeps {
  /** resolves the not-logged-in matcher; defaults to importing the SDK's */
  loadMatcher?: () => Promise<NotLoggedInMatcher>
}

export interface RetryGuard {
  /** apply the guard to one retry hook input; never rejects */
  decide(input: RetryInput): Promise<void>
}

/** Read text before retry/discovery decisions; a login phrase refuses retries even if SDK classification declines.
 * Non-text errors bypass this backstop; it never invents the SDK's structured login marker. */
export function isNotLoggedInMessage(value: unknown): boolean {
  const message =
    typeof value === "string"
      ? value
      : typeof value === "object" && value !== null
        ? (value as { message?: unknown }).message
        : undefined
  return typeof message === "string" && (/\bnot logged in\b/i.test(message) || NOT_LOGGED_IN_PHRASES.some((phrase) => message.includes(phrase)))
}

async function loadSdkMatcher(): Promise<NotLoggedInMatcher> {
  const sdk = await import("kiro-acp-ai-provider")
  const matcher = (sdk as { isKiroNotLoggedInError?: unknown }).isKiroNotLoggedInError
  if (typeof matcher !== "function") {
    throw new Error("the installed SDK does not export isKiroNotLoggedInError")
  }
  return matcher as NotLoggedInMatcher
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// build the guard. The SDK matcher is loaded on first use and kept once it
// resolves; a failed load is reported once per guard and falls back to the
// local phrase check for that call, leaving a later call free to try again.
export function createRetryGuard(deps: RetryGuardDeps = {}): RetryGuard {
  const loadMatcher = deps.loadMatcher ?? loadSdkMatcher
  let matcher: NotLoggedInMatcher | undefined
  let loadFailureReported = false

  async function resolveMatcher(): Promise<NotLoggedInMatcher> {
    if (matcher !== undefined) return matcher
    try {
      matcher = await loadMatcher()
      return matcher
    } catch (error) {
      if (!loadFailureReported) {
        loadFailureReported = true
        console.error(
          `${LOG_PREFIX} not-logged-in matcher unavailable, using the built-in phrase check: ${describeError(error)}`,
        )
      }
      return isNotLoggedInMessage
    }
  }

  return {
    async decide(input: RetryInput): Promise<void> {
      try {
        const error = input.error
        if (typeof error?.message === "string" && (isPolicyRefusal(error.message) || isEngineRefusal(error.message) || isStartupRefusal(error.message))) {
          input.decision = { retry: false }
          return
        }
        const match = await resolveMatcher()
        try {
          if (match(error)) input.decision = { retry: false }
        } finally {
          if (isNotLoggedInMessage(error)) input.decision = { retry: false }
        }
      } catch (error) {
        // Keep any local login refusal already applied if SDK classification fails.
        console.error(`${LOG_PREFIX} retry guard could not classify the error: ${describeError(error)}`)
      }
    },
  }
}

// register the `retry` session hook driving the guard, scoped to `providerID`
// (the kiro provider id, passed by the caller so this module imports no
// sibling module). Returns one disposer that unregisters the hook.
export async function registerRetryGuard(
  context: Plugin.Context,
  guard: RetryGuard,
  providerID: string,
): Promise<() => Promise<void>> {
  // providerID scoping per installed d.ts ModelHookOptions
  // (dist/promise/registration.d.ts): the hook only fires for kiro failures
  const registration = await context.session.hook(
    "retry",
    async (input) => {
      await guard.decide(input)
    },
    { providerID },
  )

  return async () => {
    await registration.dispose()
  }
}
