import { expect, test, vi } from "vitest"
import { accountError } from "../src/server/api-key"
import { createRetryGuard, isNotLoggedInMessage, type RetryInput } from "../src/server/retry"
import { ACCOUNT_REFUSED, KEY_REJECTED, NO_MODEL_LIST } from "../src/server/startup"

const key = { type: "key", key: "made-up-key-a" } as const
const login = { type: "login" } as const
/** An error as the SDK builds it from Kiro's reply. */
const reply = (message: string, code: number, data?: unknown) => Object.assign(new Error(message), { code, data })
const bearer = "Encountered an error in the response stream: The bearer token included in the request is invalid. (request_id: 1)"

test.each<[string, unknown, string]>([
  ["v2's bearer text", reply("Internal error", -32603, bearer), KEY_REJECTED],
  ["v2's bearer text with stderr", reply("Internal error\n\nkiro-cli stderr:\nnoise", -32603, bearer), KEY_REJECTED],
  ...["ModelRegistryAccessDeniedError", "ModelRegistryUnauthenticatedError", "TokenExpiredError", "TokenInvalidError",
    "AccessDeniedError", "SignInRequiredError"].map((errorType): [string, unknown, string] =>
    [`v3's ${errorType}`, reply("Kiro's own words", -32000, { errorType }), KEY_REJECTED]),
  ["a key that Kiro's log calls invalid", reply("The API key was rejected", -1, { reason: "api-key-rejected" }), KEY_REJECTED],
])("%s becomes one permanent text", async (_name, error, text) => {
  expect((accountError(key, error) as Error).message).toBe(text)
  expect(await retried(text)).toBe(false)
  expect(accountError(login, error), "a login keeps the error").toBe(error)
})

test.each<[string, unknown]>([
  ["no list on v3", reply("Model options did not become available within 2000ms", -1, { reason: "model-options-unavailable" })],
  ["no list on v2", reply("Kiro sent no model list", -1, { reason: "model-options-unavailable" })],
  ["a refused model selection on v2",
    reply("Model selection was not confirmed: Failed to fetch models: service error", -1, { reason: "model-not-confirmed" })],
])("%s may only be slow: it names the key as one cause and may be retried", async (_name, error) => {
  expect((accountError(key, error) as Error).message).toBe(NO_MODEL_LIST)
  expect(await retried(NO_MODEL_LIST)).toBe(true)
  expect(accountError(login, error), "a login keeps the error").toBe(error)
})

test.each(["AccountNotSupportedError", "TemporarilySuspendedError", "SeatUnavailableError", "NewUserAccessPausedError"])(
  "%s keeps Kiro's own text and is not retried", async (errorType) => {
    const { message } = accountError(key, reply("Ask your administrator for a seat.", -32000, { errorType })) as Error
    expect(message).toBe(`${ACCOUNT_REFUSED} Ask your administrator for a seat.`)
    expect(await retried(message)).toBe(false)
  })

test.each([
  reply("Too many requests", -32000, { errorType: "ThrottlingError", retryErrorType: "THROTTLING" }),
  reply("Kiro could not load the available models.", -32000, { errorType: "ModelRegistryUnavailableError" }),
  reply("Service unavailable", -32000, { errorType: "ServerError" }),
  reply("Internal error", -32603, { detail: "no text" }),
  reply("Internal error", -32603),
  reply("Model selection was not confirmed", -1, { reason: "model-not-confirmed" }),
  reply("Model selection was not confirmed: Model is busy", -1, { reason: "model-not-confirmed" }),
  reply("Failed to fetch models: service error", -1),
  new Error("connect ECONNREFUSED"),
  "a plain text",
  undefined,
])("a temporary or unknown failure is left alone: %s", async (error) => {
  expect(accountError(key, error)).toBe(error)
  if (error instanceof Error) expect(await retried(error.message)).toBe(true)
})

test("other internal errors of v2 show Kiro's detail and may be retried", async () => {
  const detail = "Encountered an error in the response stream: throttled, costs $& and $1"
  const { message } = accountError(key, reply("Internal error\n\nkiro-cli stderr:\nnoise", -32603, detail)) as Error
  expect(message).toBe(`${detail}\n\nkiro-cli stderr:\nnoise`)
  expect(await retried(message)).toBe(true)
})

test("a login without a stored login names the unused variable only while the server has it", () => {
  vi.stubEnv("KIRO_API_KEY", undefined)
  const error = new Error("Not logged in. Run 'kiro-cli login' to authenticate.")
  expect(accountError(login, error)).toBe(error)
  vi.stubEnv("KIRO_API_KEY", key.key)
  const { message } = accountError(login, error) as Error
  expect(message.startsWith(error.message)).toBe(true)
  expect(message).toContain('"opencode auth logout"')
  expect(message).not.toContain(key.key)
  expect(isNotLoggedInMessage(message)).toBe(true)
  const other = new Error("connect ECONNREFUSED")
  expect(accountError(login, other)).toBe(other)
  vi.unstubAllEnvs()
})

async function retried(message: string) {
  const input: RetryInput = { error: { type: "unknown", message }, decision: { retry: true, delay: 100 } }
  await createRetryGuard({ loadMatcher: async () => () => false }).decide(input)
  return input.decision.retry
}
