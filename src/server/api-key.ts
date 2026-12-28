// What a connected API key needs around each use: a check that kiro-cli would not use a stored login
// instead, and one text for each way Kiro turns the key down.
//
// kiro-cli prefers a stored login over the key and opens a session even for a key it rejects, so
// neither is noticed before the message has gone to the wrong account or failed without a reason.
import type { Plugin } from "@opencode/plugin"
import type { KiroACPProvider } from "kiro-acp-ai-provider"
import { KIRO_API_KEY, type KiroAccount, verifyAccount } from "./account.js"
import { separatesLogin } from "./private-place.js"
import { isNotLoggedInMessage } from "./retry.js"
import { ACCOUNT_REFUSED, KEY_REJECTED, NO_MODEL_LIST, SEPARATE_LOGIN, STORED_LOGIN } from "./startup.js"

/** Not among the refusals the retry guard knows, so the host may send the message again. */
export const LOGIN_UNKNOWN = "This message was not sent: it could not be determined whether kiro-cli is logged in " +
  "and would use that login instead of the connected API key."
const UNUSED_KEY = `${KIRO_API_KEY} is set but not used by this connection; to use it, remove the Kiro CLI Login connection with "opencode auth logout".`

type Env = Record<string, string> | undefined
type Language = ReturnType<KiroACPProvider["languageModel"]>
type Request = Parameters<Language["doStream"]>[0]

/** A provider's account, the environment of its kiro-cli and the sessions that passed a check on it. */
export interface ProviderAccount {
  readonly account: KiroAccount
  readonly env: Env
  readonly checked: Set<string>
}

const REJECTED = new Set<unknown>([
  "ModelRegistryAccessDeniedError", "ModelRegistryUnauthenticatedError", "TokenExpiredError", "TokenInvalidError",
  "AccessDeniedError", "SignInRequiredError",
])
// Reasons KEY_REJECTED does not cover, so Kiro's own text stays.
const REFUSED = new Set<unknown>([
  "AccountNotSupportedError", "TemporarilySuspendedError", "SeatUnavailableError", "NewUserAccessPausedError",
])
const INVALID_BEARER = "bearer token included in the request is invalid"

/** The error to show when a request or a model listing of this account failed. */
export function accountError(account: KiroAccount, error: unknown): unknown {
  if (!(error instanceof Error)) return error
  const { message, code, data } = error as Error & { code?: unknown; data?: unknown }
  const shown = (text: string) => new Error(text, { cause: error })
  if (account.type === "login") {
    return process.env[KIRO_API_KEY]?.trim() && isNotLoggedInMessage(message) ? shown(`${message}\n${UNUSED_KEY}`) : error
  }
  const { errorType, reason } = Object(data) as { errorType?: unknown; reason?: unknown }
  if (reason === "api-key-rejected" || REJECTED.has(errorType)) return shown(KEY_REJECTED)
  // Kiro looks the same for a slow service. v2 looks for the list again when the SDK selects the model.
  const unlisted = reason === "model-not-confirmed" && message.includes("Failed to fetch models")
  if (unlisted || reason === "model-options-unavailable") return shown(NO_MODEL_LIST)
  if (REFUSED.has(errorType)) return shown(`${ACCOUNT_REFUSED} ${message}`)
  if (code !== -32603 || typeof data !== "string" || !data) return error
  return shown(data.includes(INVALID_BEARER) ? KEY_REJECTED : message.replace("Internal error", () => data))
}

/** Rejects unless kiro-cli, started with exactly this environment, definitely has no login to use instead of the key. */
export async function refuseStoredLogin(env: Env, signal?: AbortSignal): Promise<void> {
  const { verifyAuthAsync } = await import("kiro-acp-ai-provider")
  signal?.throwIfAborted()
  const check = verifyAuthAsync({ fresh: true, env: { ...env, [KIRO_API_KEY]: "" } })
  const status = await (signal === undefined ? check : Promise.race([check, new Promise<never>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true })
  })]))
  if (status.authenticated) throw new Error(separatesLogin() ? SEPARATE_LOGIN : STORED_LOGIN)
  if (status.inconclusive) throw new Error(LOGIN_UNKNOWN)
}

/** Whether a request brings tool results; the host adds their files as a user message of its own. */
function bringsResults(prompt: Request["prompt"]): boolean {
  const last = prompt.at(-1)
  if (last?.role !== "user") return last?.role === "tool"
  const [text, ...files] = last.content
  return prompt.at(-2)?.role === "tool" && text?.type === "text" && text.text === "Attached media from tool result:" &&
    files.length > 0 && files.every(({ type }) => type === "file")
}

/** Compares each request's account with the connection right before it is sent, checks a key and translates
 * the errors of an account whose environment this plugin changes. `keyInUse` as in `verifyAccount`. */
export function guardAccount<T>(
  model: T, context: Plugin.Context, { account, env, checked }: ProviderAccount, keyInUse: () => boolean,
): T {
  if (typeof model !== "object" || model === null) return model
  if (!["doStream", "doGenerate"].some((key) => typeof Reflect.get(model, key) === "function")) return model
  const admit = async ({ prompt, headers, abortSignal }: Request) => {
    if (account.type === "login") return verifyAccount(context, account, keyInUse, abortSignal)
    // OpenCode 2.0.4 sends only the second one.
    const sessionID = headers?.["x-opencode-session-id"] ?? headers?.["x-session-affinity"]
    const continues = bringsResults(prompt) && sessionID !== undefined && checked.has(sessionID)
    if (!continues) await refuseStoredLogin(env, abortSignal)
    await verifyAccount(context, account, keyInUse, abortSignal)
    abortSignal?.throwIfAborted()
    if (sessionID !== undefined) checked.add(sessionID)
  }
  return new Proxy(model, {
    get(target, key, receiver) {
      const method = Reflect.get(target, key, receiver)
      if ((key !== "doStream" && key !== "doGenerate") || typeof method !== "function") return method
      return async (options: Request) => {
        try {
          await admit(options)
          const result = await Reflect.apply(method, target, [options])
          return key === "doStream" && env ? { ...result, stream: translate(result.stream, account) } : result
        } catch (error) { throw accountError(account, error) }
      }
    },
  })
}

// A plain reader instead of a transform: a cancellation has to reach the SDK in the same call.
function translate(
  stream: Awaited<ReturnType<Language["doStream"]>>["stream"], account: KiroAccount,
): typeof stream {
  const reader = stream.getReader()
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) controller.close()
        else controller.enqueue(value.type === "error" ? { ...value, error: accountError(account, value.error) } : value)
      } catch (error) { controller.error(accountError(account, error)) }
    },
    cancel: (reason) => reader.cancel(reason),
  }, { highWaterMark: 0 })
}
