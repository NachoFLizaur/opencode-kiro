// Retry safety net for failures that another attempt cannot fix.
//
// The host retries unknown errors up to ten times and fires the `retry` session
// hook with a decision the plugin may override. This module turns it into "do
// not retry" for: not-logged-in errors, a missing kiro-cli, engine refusals,
// agent-mode policy refusals, unknown model ids, conversations too large to
// replay, the startup queue's own refusals, final answers about a connected API
// key, and requests that a user interrupt ended. Every other error keeps the host's proposal.
//
// Login matching: the SDK's `isKiroNotLoggedInError` is consulted first. It checks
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
import {
  ACCOUNT_CHANGED, ACCOUNT_REFUSED, KEY_REJECTED, MODEL_UNAVAILABLE, PRIVATE_DIRECTORY,
  SEPARATE_LOGIN, STARTUP_CANCELLED, STARTUP_CHECK_FAILED, STARTUP_TIMEOUT, STILL_ANSWERING, STORED_LOGIN,
} from "./startup.js"

const LOG_PREFIX = "[opencode-kiro]"

// kiro-cli's own phrase starts a text, a line or a sentence; other tools name what they are "not logged in to".
const NOT_LOGGED_IN = /(?:^\s*|[.:]\s+)(?:you are )?not logged in\b(?! to\b)/im
// Retain older SDK login guidance alongside that phrase.
const NOT_LOGGED_IN_PHRASES: readonly string[] = [
  "Not logged in. Run 'kiro-cli login'",
  "does not appear logged in",
]

const MODE_ERROR_MESSAGE = "Kiro did not activate the configured agent mode"

/** Stable SDK refusal prefixes prevent retries without changing unrelated decisions. */
export function isEngineRefusal(message: string): boolean {
  return message.includes("Kiro v3 unavailable:") || message.includes("Kiro v2 unavailable:") ||
    message.includes("No supported Kiro engine:")
}

const POLICY_CAUSES = new Set([
  "session mode mismatch", "config mode mismatch", "inline agent not found", "agent mode changed",
  "foreign mode selection refused", "malformed mode notification", "malformed config notification",
  "session configuration budget exceeded", "malformed session update", "malformed security notification",
  "malformed own bridge status", "malformed tools notification", "foreign tool tag",
  "foreign tool permission requested", "unknown tool tag source", "registration notification overflow",
  "own bridge tags missing", "own bridge reported failure", "own bridge disconnected without cancellation",
])

/** How the SDK's own error starts when the environment it was given has no kiro-cli. */
export const MISSING_CLI = "No kiro-cli executable on "

// The same history is replayed on every attempt, so it stays too large.
const REPLAY_TOO_LARGE = [
  "System instructions and current query exceed the replay context window",
  "Replay context window cannot retain tool call names",
]

function isStartupRefusal(message: string): boolean {
  return message.startsWith(STARTUP_TIMEOUT) || message.startsWith(STARTUP_CHECK_FAILED) ||
    message === STARTUP_CANCELLED || message === ACCOUNT_CHANGED || message === STILL_ANSWERING ||
    (message.startsWith('Kiro model "') && message.endsWith(MODEL_UNAVAILABLE))
}

/** Final answers about a connected API key; another attempt with it ends the same way. */
export function isKeyRefusal(message: string): boolean {
  return [STORED_LOGIN, SEPARATE_LOGIN, PRIVATE_DIRECTORY, KEY_REJECTED, ACCOUNT_REFUSED]
    .some((text) => message.startsWith(text))
}

function isPermanent(message: string): boolean {
  return isPolicyRefusal(message) || isEngineRefusal(message) || isStartupRefusal(message) || isKeyRefusal(message) ||
    message.includes(MISSING_CLI) || message.includes("Unknown model id: ") ||
    REPLAY_TOO_LARGE.some((text) => message.includes(text))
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
  readonly sessionID?: string
  readonly error: RetryError
  decision: RetryDecision
}

export type NotLoggedInMatcher = (value: unknown) => boolean

export interface RetryGuardDeps {
  /** resolves the not-logged-in matcher; defaults to importing the SDK's */
  loadMatcher?: () => Promise<NotLoggedInMatcher>
  wasInterrupted?: (sessionID: string) => boolean
}

export interface RetryGuard {
  /** apply the guard to one retry hook input; never rejects */
  decide(input: RetryInput): Promise<void>
}

/** Login text refuses retries even if SDK classification declines;
 * non-text errors bypass this check without acquiring a structured login marker. */
export function isNotLoggedInMessage(value: unknown): boolean {
  const message =
    typeof value === "string"
      ? value
      : typeof value === "object" && value !== null
        ? (value as { message?: unknown }).message
        : undefined
  return typeof message === "string" &&
    (NOT_LOGGED_IN.test(message) || NOT_LOGGED_IN_PHRASES.some((phrase) => message.includes(phrase)))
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
        const interrupted = error?.message === "Request was cancelled by user" &&
          deps.wasInterrupted?.(input.sessionID ?? "")
        if (interrupted || (typeof error?.message === "string" && isPermanent(error.message))) {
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
