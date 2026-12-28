// The Kiro account a connection stands for, and the environment that makes kiro-cli use it.
//
// kiro-cli reads an API key from KIRO_API_KEY and treats an empty value as unset. A key therefore
// reaches it only through the environment of its own process, never through provider settings.
import type { Plugin } from "@opencode/plugin"
import { privatePlace } from "./private-place.js"
import { ACCOUNT_CHANGED, STARTUP_CHECK_FAILED } from "./startup.js"

export const KIRO_API_KEY = "KIRO_API_KEY"
/** Non-secret value stored for a Kiro CLI login; the host passes it to the AI SDK hooks as `apiKey`.
 * A login imported from OpenCode 1 has another value, possibly an old token, so it is never logged or shown. */
export const LOGIN_ACCESS = "kiro-cli"

// The integration's and the provider's id; importing them would close an import cycle.
const KIRO_ID = "kiro"

const BLANK = `${STARTUP_CHECK_FAILED} The connected Kiro API key is blank. Connect Kiro again or correct ${KIRO_API_KEY}.`
const OTHER_VARIABLE = `${STARTUP_CHECK_FAILED} kiro-cli reads its API key only from ${KIRO_API_KEY}. Set ${KIRO_API_KEY} and remove the other variable from the Kiro provider's "env".`
const UNREADABLE = `${STARTUP_CHECK_FAILED} OpenCode could not read the connected Kiro credential. Connect Kiro again.`

/** Either the login kiro-cli stores itself or an API key. */
export type KiroAccount = { readonly type: "login" } | { readonly type: "key"; readonly key: string }
const LOGIN: KiroAccount = { type: "login" }

/** Whether two accounts are the same one; every login counts as the same. */
export function sameAccount(one: KiroAccount, other: KiroAccount): boolean {
  return one.type === "login" || other.type === "login" ? one.type === other.type : one.key === other.key
}

/** Whether a connection is a key by its description alone. */
function namesKey(connection: unknown): boolean {
  const { type, method } = (connection ?? {}) as { type?: unknown; method?: unknown }
  return type === "env" || method === "key"
}

async function storedValue(context: Plugin.Context, connection: unknown) {
  const connections = context.integration.connection
  if (typeof connections.resolve !== "function") return undefined
  try { return await connections.resolve(connection as Parameters<typeof connections.resolve>[0]) } catch {
    // The host's own error is dropped: its text is not known to be free of the credential.
    throw new Error(UNREADABLE)
  }
}

/** Account of a connection; rejects for a blank or unreadable key instead of falling back to the login. */
export async function connectedAccount(context: Plugin.Context, connection: unknown): Promise<KiroAccount> {
  const { type, method, name } = connection as { type?: unknown; method?: unknown; name?: unknown }
  if (method === "oauth") return LOGIN
  // The user's configuration can replace the names this plugin registers.
  if (type === "env" && name !== KIRO_API_KEY) throw new Error(OTHER_VARIABLE)
  const resolves = typeof context.integration.connection.resolve === "function"
  const value = await storedValue(context, connection)
  if (value?.type === "oauth") return LOGIN
  if (value?.type === "key") {
    const key = value.key.trim()
    if (!key) throw new Error(BLANK)
    return { type: "key", key }
  }
  if (type === "env" || method === "key" || (type === "credential" && resolves)) throw new Error(UNREADABLE)
  return LOGIN
}

// OpenCode reads its own store in milliseconds. After this a read is stuck, and a login does not depend on it.
const LOGIN_READ_MS = 2_000

// What `read` finds, or undefined once `limit` has passed; rejects on an abort.
async function answer<T>(read: () => Promise<T>, signal?: AbortSignal, limit?: number): Promise<T | undefined> {
  signal?.throwIfAborted()
  let timer: ReturnType<typeof setTimeout> | undefined
  let abort = () => {}
  try {
    return await Promise.race([read(), new Promise<undefined>((resolve, reject) => {
      if (limit !== undefined) timer = setTimeout(resolve, limit, undefined)
      abort = () => reject(signal?.reason)
      signal?.addEventListener("abort", abort, { once: true })
    })])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", abort)
  }
}

// What `read` makes of the active connection, or undefined if the host cannot say in time. If the connection or
// `asKey` names a key, that is a refusal instead.
async function askForLogin<T>(
  context: Plugin.Context, read: (active: unknown) => Promise<T>, asKey = false, signal?: AbortSignal,
): Promise<T | undefined> {
  let active: unknown
  const found = await answer(async () => read(active = await context.integration.connection.active(KIRO_ID)), signal, LOGIN_READ_MS)
    .catch((error: unknown) => {
      if (signal?.aborted || asKey || namesKey(active)) throw error
      return undefined
    })
  if (found === undefined && (asKey || namesKey(active))) throw new Error(ACCOUNT_CHANGED)
  return found
}

const accountOf = async (context: Plugin.Context, active: unknown) => (active ? connectedAccount(context, active) : LOGIN)

/** Account of a provider the host asks for with this `apiKey`; rejects when it is not the connected one. */
export async function requestedAccount(context: Plugin.Context, apiKey: unknown): Promise<KiroAccount> {
  if (typeof apiKey !== "string") return LOGIN
  const compare = async (active: unknown): Promise<KiroAccount | false> => {
    // The host passes a configured `apiKey` on, which is no account; any other key was removed meanwhile.
    if (!active) return (apiKey === LOGIN_ACCESS || (await configuredSettings(context))?.apiKey === apiKey) && LOGIN
    const account = await connectedAccount(context, active)
    if (account.type === "key") return account.key === apiKey.trim() && account
    if (apiKey === LOGIN_ACCESS) return account
    const login = await storedValue(context, active)
    return login?.type === "oauth" && login.access === apiKey && account
  }
  // Kiro's documentation shows its keys with this prefix; without it, the value can be an imported login's token.
  const account = await askForLogin(context, compare, apiKey.trim().startsWith("ksk_"))
  if (account === false) throw new Error(ACCOUNT_CHANGED)
  return account ?? LOGIN
}

/** Rejects unless this account is still the connected one. If the host cannot say, a login goes on, as it needs
 * nothing from the host, but not while `keyInUse`: the key may be the connected account. */
export async function verifyAccount(
  context: Plugin.Context, account: KiroAccount, keyInUse: () => boolean = () => false, signal?: AbortSignal,
): Promise<void> {
  const read = (active: unknown) => accountOf(context, active)
  const current = account.type === "login" ? await askForLogin(context, read, false, signal)
    : await answer(async () => read(await context.integration.connection.active(KIRO_ID)), signal)
  if (current ? !sameAccount(current, account) : keyInUse()) throw new Error(ACCOUNT_CHANGED)
}

// The host adds them after this plugin's transform, so they are read on demand.
async function configuredSettings(context: Plugin.Context) {
  try { return (await context.provider.get({ providerID: KIRO_ID })).data.settings } catch { return undefined }
}

/** The `env` configured for the provider. */
export async function configuredEnv(context: Plugin.Context): Promise<unknown> {
  return (await configuredSettings(context))?.env
}

/** Environment overrides that make kiro-cli use this account, or undefined when nothing has to change.
 * For a key it throws if kiro-cli cannot be kept apart from its stored login. */
export function accountEnv(account: KiroAccount, configured: unknown): Record<string, string> | undefined {
  let env = configured as Record<string, string> | null | undefined
  // Windows ignores the case of variable names; of two spellings kiro-cli would get either.
  if (env && process.platform === "win32") {
    env = Object.fromEntries(Object.entries(env).map(([name, value]) =>
      [name.toUpperCase() === KIRO_API_KEY ? KIRO_API_KEY : name, value]))
  }
  if (account.type === "key") return { ...env, ...privatePlace(env), [KIRO_API_KEY]: account.key }
  return process.env[KIRO_API_KEY] || env?.[KIRO_API_KEY] ? { ...env, [KIRO_API_KEY]: "" } : undefined
}

/** Environment overrides for logging in or using the login, with the configured `env`. */
export async function loginEnv(context: Plugin.Context): Promise<Record<string, string> | undefined> {
  return accountEnv(LOGIN, await configuredEnv(context))
}
