import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createKiroAcp, verifyAuthAsync, type AuthStatus, type KiroACPProvider } from "kiro-acp-ai-provider"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { LOGIN_UNKNOWN } from "../src/server/api-key"
import { createRetryGuard, type RetryInput } from "../src/server/retry"
import { ACCOUNT_CHANGED, KEY_REJECTED, NO_MODEL_LIST, SEPARATE_LOGIN, STORED_LOGIN } from "../src/server/startup"
import { flush, onPlatform, setupServer } from "./helpers/server-harness"

vi.mock("kiro-acp-ai-provider", () => ({ createKiroAcp: vi.fn(), listModels: vi.fn(), verifyAuthAsync: vi.fn() }))

const KEY = "made-up-key-a"
const LOGIN = { type: "credential", id: "login", label: "Kiro", method: "oauth" }
/** The same login on a host that does not name the kind of a connection. */
const UNNAMED = { type: "credential", id: "login", label: "Kiro" }
const STORED = { type: "credential", id: "stored", label: "Kiro 2", method: "key" }
const out: AuthStatus = { installed: true, authenticated: false }
const USER = { role: "user", content: [] }
const TOOL = { role: "tool", content: [] }

const sent = vi.fn()
let connection: unknown
let value: string
let answer: () => Promise<unknown>

let data: string

beforeEach(() => {
  onPlatform("linux")
  data = mkdtempSync(join(tmpdir(), "kiro-key-"))
  vi.stubEnv("XDG_DATA_HOME", data)
  for (const name of ["KIRO_API_KEY", "KIRO_HOME", "KIRO_RUNTIME_DIR"]) vi.stubEnv(name, undefined)
  vi.spyOn(console, "error").mockImplementation(() => {})
  connection = STORED
  value = KEY
  answer = async () => ({ type: "text", text: "answered" })
  sent.mockReset()
  vi.mocked(verifyAuthAsync).mockReset().mockResolvedValue(out)
  vi.mocked(createKiroAcp).mockReset().mockImplementation(() => ({
    shutdown: async () => {},
    languageModel: () => ({
      async doGenerate(options: unknown) { sent(options); return answer() },
      async doStream(options: unknown) {
        sent(options)
        return { stream: new ReadableStream({ async pull(controller) { controller.enqueue(await answer()); controller.close() } }) }
      },
    }),
  }) as unknown as KiroACPProvider)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(data, { recursive: true, force: true, maxRetries: 3 })
})

type Request = { prompt?: unknown[]; sessionID?: string; header?: string; abortSignal?: AbortSignal; stream?: boolean }

async function setup(env?: Record<string, string>) {
  const server = await setupServer({ discover: false }, "/project", undefined, () => connection,
    { resolve: async (item) => item === LOGIN || item === UNNAMED ? { type: "oauth", access: "kiro-cli" } : { type: "key", key: value } })
  /** A model as OpenCode gets it; like OpenCode, it can be kept and used again after a switch. */
  async function model(apiKey = connection === LOGIN || connection === UNNAMED ? "kiro-cli" : KEY, extra: Record<string, string> = {}) {
    const options = { cwd: "/project", apiKey, ...(env || extra.HOME ? { env: { ...env, ...extra } } : {}) }
    const language = await server.language(await server.sdk(options), undefined, options) as {
      doGenerate(options: object): Promise<unknown>
      doStream(options: object): Promise<{ stream: ReadableStream<unknown> }>
    }
    return async ({ prompt = [USER], sessionID = "one", header = "x-opencode-session-id", abortSignal, stream = true }: Request = {}) => {
      const request = { prompt, abortSignal, headers: { [header]: sessionID } }
      if (!stream) return language.doGenerate(request)
      const parts: unknown[] = []
      for await (const part of (await language.doStream(request)).stream) parts.push(part)
      return parts
    }
  }
  return { server, model, send: await model() }
}

test("a key is used once a fresh check in the environment of its own kiro-cli found no login", async () => {
  const { send } = await setup({ HOME: "/kiro" })
  expect(await send()).toEqual([{ type: "text", text: "answered" }])
  expect(await send({ stream: false })).toEqual({ type: "text", text: "answered" })
  expect(vi.mocked(verifyAuthAsync).mock.calls).toEqual(Array(2).fill([{ fresh: true, env: {
    HOME: "/kiro", KIRO_API_KEY: "", XDG_DATA_HOME: join(data, "opencode-kiro/api-key-home"), KIRO_RUNTIME_DIR: join(data, "kiro-cli/runtime"),
  } }]))
  expect(sent).toHaveBeenCalledTimes(2)
  const { env } = vi.mocked(createKiroAcp).mock.calls[0]![0]!
  expect({ ...env, KIRO_API_KEY: "" }, "only the key differs").toEqual(vi.mocked(verifyAuthAsync).mock.calls[0]![0]!.env)
})

test.each<[string, string, string[]]>([
  ["win32", STORED_LOGIN, ['"kiro-cli logout"', '"Kiro CLI Login"']],
  ["linux", SEPARATE_LOGIN, ["report this", '"Kiro CLI Login"']],
  ["darwin", SEPARATE_LOGIN, ["report this", '"Kiro CLI Login"']],
])("a login that kiro-cli would use after a passed check refuses the next message on %s", async (platform, text, advice) => {
  onPlatform(platform)
  const { send } = await setup()
  await send()
  vi.mocked(verifyAuthAsync).mockResolvedValue({ installed: true, authenticated: true })
  for (const stream of [true, false]) await expect(send({ stream })).rejects.toThrow(text)
  expect(sent).toHaveBeenCalledOnce()
  for (const part of advice) expect(text).toContain(part)
  expect(text.includes("logout"), "a logout helps only without a private place").toBe(platform === "win32")
  expect(await retried(text)).toBe(false)
})

test("a check without an answer sends nothing and may be retried", async () => {
  const { send } = await setup()
  vi.mocked(verifyAuthAsync).mockResolvedValue({ ...out, inconclusive: true })
  await expect(send()).rejects.toThrow(LOGIN_UNKNOWN)
  expect(sent).not.toHaveBeenCalled()
  expect(await retried(LOGIN_UNKNOWN)).toBe(true)
})

test("a missing kiro-cli keeps its own error", async () => {
  const { send } = await setup()
  vi.mocked(verifyAuthAsync).mockResolvedValue({ installed: false, authenticated: false })
  answer = async () => { throw new Error("No kiro-cli executable on PATH") }
  await expect(send({ stream: false })).rejects.toThrow("No kiro-cli executable on PATH")
})

test("tool results need no check in a session that passed one on the same provider", async () => {
  const { send, model } = await setup()
  const tools = [USER, { role: "assistant", content: [] }, TOOL]
  await send({ prompt: tools })
  expect(verifyAuthAsync, "first request of the provider").toHaveBeenCalledTimes(1)
  await send({ prompt: tools })
  expect(verifyAuthAsync).toHaveBeenCalledTimes(1)
  await send({ prompt: tools, sessionID: "two" })
  expect(verifyAuthAsync, "another session").toHaveBeenCalledTimes(2)
  await (await model(undefined, { HOME: "/other" }))({ prompt: tools })
  expect(verifyAuthAsync, "another provider").toHaveBeenCalledTimes(3)
  await send({ prompt: [...tools, USER] })
  expect(verifyAuthAsync, "a new message after tool results").toHaveBeenCalledTimes(4)
})

test("tool results are recognized on hosts that name the session only for affinity, and never without a session", async () => {
  const { send } = await setup()
  const tools = [USER, TOOL]
  for (let i = 0; i < 2; i++) await send({ prompt: tools, header: "x-session-affinity" })
  expect(verifyAuthAsync).toHaveBeenCalledTimes(1)
  for (let i = 0; i < 2; i++) await send({ prompt: tools, header: "user-agent" })
  expect(verifyAuthAsync).toHaveBeenCalledTimes(3)
})

test("files of a tool result, which the host adds as a user message, need no new check", async () => {
  const { send } = await setup()
  const files = { role: "user", content: [{ type: "text", text: "Attached media from tool result:" }, { type: "file" }] }
  await send({ prompt: [USER, TOOL] })
  await send({ prompt: [USER, TOOL, files] })
  expect(verifyAuthAsync).toHaveBeenCalledTimes(1)
  // The user's own words.
  await send({ prompt: [USER, files] })
  await send({ prompt: [USER, TOOL, { role: "user", content: files.content.slice(0, 1) }] })
  await send({ prompt: [USER, TOOL, { role: "user", content: [...files.content, { type: "text", text: "and now?" }] }] })
  expect(verifyAuthAsync).toHaveBeenCalledTimes(4)
})

test("a refused session has not passed a check", async () => {
  const { send } = await setup()
  vi.mocked(verifyAuthAsync).mockResolvedValue({ ...out, inconclusive: true })
  await expect(send()).rejects.toThrow(LOGIN_UNKNOWN)
  await expect(send({ prompt: [USER, TOOL] })).rejects.toThrow(LOGIN_UNKNOWN)
})

test.each<[string, () => void]>([
  ["a login", () => { connection = LOGIN }],
  ["another key", () => { value = "made-up-key-b" }],
  ["nothing", () => { connection = undefined }],
])("a switch to %s during the check refuses the message", async (_name, change) => {
  const { send } = await setup()
  vi.mocked(verifyAuthAsync).mockImplementation(async () => { change(); return out })
  await expect(send()).rejects.toThrow(ACCOUNT_CHANGED)
  expect(sent).not.toHaveBeenCalled()
})

test("a kept model whose key was replaced without an event is refused, also for tool results", async () => {
  const { send } = await setup()
  await send()
  value = "made-up-key-b"
  await expect(send()).rejects.toThrow(ACCOUNT_CHANGED)
  await expect(send({ prompt: [USER, TOOL] })).rejects.toThrow(ACCOUNT_CHANGED)
  expect(sent).toHaveBeenCalledOnce()
})

test.each([true, false])("an interrupt ends the check (stream %s)", async (stream) => {
  const { send } = await setup()
  let finish!: (status: AuthStatus) => void
  vi.mocked(verifyAuthAsync).mockReturnValue(new Promise((resolve) => { finish = resolve }))
  const abort = new AbortController()
  const request = expect(send({ stream, abortSignal: abort.signal })).rejects.toThrow("stopped")
  await flush()
  expect(verifyAuthAsync).toHaveBeenCalledOnce()
  abort.abort(new Error("stopped"))
  await request
  finish(out)
  await flush()
  expect(sent).not.toHaveBeenCalled()
})

const kiro = (message: string, code: number, data: unknown) => Object.assign(new Error(message), { code, data })
test.each([
  ["v2", kiro("Internal error", -32603, "The bearer token included in the request is invalid."), KEY_REJECTED],
  ["v3", kiro("Kiro could not load the available models.", -32000, { errorType: "ModelRegistryAccessDeniedError" }), KEY_REJECTED],
  ["before the prompt", kiro("The API key was rejected", -1, { reason: "api-key-rejected" }), KEY_REJECTED],
  ["no list on v2", kiro("Model selection was not confirmed: Failed to fetch models: service error", -1, { reason: "model-not-confirmed" }), NO_MODEL_LIST],
  ["no list on v3", kiro("Model options did not become available within 2000ms", -1, { reason: "model-options-unavailable" }), NO_MODEL_LIST],
])("a failure of a key reads the same in error parts, broken streams and rejected calls: %s", async (_engine, error, text) => {
  const { send } = await setup()
  answer = async () => ({ type: "error", error })
  expect(await send()).toEqual([{ type: "error", error: expect.objectContaining({ message: text }) }])
  answer = async () => { throw error }
  await expect(send()).rejects.toThrow(text)
  await expect(send({ stream: false })).rejects.toThrow(text)
  expect(sent, "one attempt each").toHaveBeenCalledTimes(3)
  expect(await retried(text), "the host may send it again").toBe(text === NO_MODEL_LIST)
})

test("cancelling an answer reaches the SDK's stream", async () => {
  const cancel = vi.fn()
  vi.mocked(createKiroAcp).mockReturnValue({ shutdown: async () => {}, languageModel: () => ({
    doStream: async () => ({ stream: new ReadableStream({ start(controller) { controller.enqueue("part") }, cancel }, { highWaterMark: 0 }) }),
  }) } as unknown as KiroACPProvider)
  const { server } = await setup()
  const language = await server.language(await server.sdk({ apiKey: KEY }), undefined) as {
    doStream(options: object): Promise<{ stream: ReadableStream<unknown> }> }
  const reader = (await language.doStream({ prompt: [USER] })).stream.getReader()
  expect((await reader.read()).value).toBe("part")
  await reader.cancel()
  expect(cancel).toHaveBeenCalledOnce()
})

test("a login gets no check and one connection read per request, with or without the variable", async () => {
  for (const variable of [undefined, KEY]) {
    vi.stubEnv("KIRO_API_KEY", variable)
    connection = LOGIN
    const { server, send } = await setup()
    server.raw.integration.connection.active.mockClear()
    expect(await send()).toEqual([{ type: "text", text: "answered" }])
    expect(await send({ stream: false })).toEqual({ type: "text", text: "answered" })
    expect(server.raw.integration.connection.active).toHaveBeenCalledTimes(2)
  }
  expect(verifyAuthAsync).not.toHaveBeenCalled()
})

const never = () => new Promise<never>(() => {})
const locked = async () => { throw new Error("database is locked") }

/** Lets every read take its whole limit. */
async function elapse<T>(work: Promise<T>): Promise<T> {
  let done = false
  void work.then(() => {}, () => {}).then(() => { done = true })
  for (let i = 0; i < 4 && !done; i++) { await flush(); await vi.advanceTimersByTimeAsync(2_000) }
  await flush()
  expect(done, "ends within its limits").toBe(true)
  return work
}

test.each([
  ["the read fails", LOGIN, "active", locked], ["the read never answers", LOGIN, "active", never],
  ["the read fails, on a host without the kind,", UNNAMED, "active", locked],
  ["the read never answers, on a host without the kind,", UNNAMED, "active", never],
  ["the credential cannot be read", UNNAMED, "resolve", locked], ["the credential never answers", UNNAMED, "resolve", never],
] as const)("a login's messages go on when %s", async (_name, login, step, broken) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  connection = login
  const { server, send, model } = await setup()
  const { active, resolve } = server.raw.integration.connection
  const read = step === "active" ? active : resolve!
  read.mockImplementation(broken)
  const answered = { type: "text", text: "answered" }
  expect(await elapse((async () => (await model(undefined, { HOME: "/first" }))())()), "first message").toEqual([answered])
  expect(await elapse(send()), "later message").toEqual([answered])
  expect(await elapse(send({ prompt: [USER, TOOL] })), "tool step").toEqual([answered])
  expect(await elapse(send({ stream: false })), "title").toEqual(answered)
  expect(sent).toHaveBeenCalledTimes(4)
  expect(vi.getTimerCount()).toBe(0)
})

test.each([
  ["login", true], ["login", false], ["key", true], ["key", false],
] as const)("an interrupt ends the connection read of a %s (stream %s)", async (kind, stream) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  connection = kind === "login" ? LOGIN : STORED
  const { server, send } = await setup()
  server.raw.integration.connection.active.mockImplementation(never)
  const abort = new AbortController()
  const added = vi.spyOn(AbortSignal.prototype, "addEventListener")
  const removed = vi.spyOn(AbortSignal.prototype, "removeEventListener")
  const outcome = send({ stream, abortSignal: abort.signal }).then(() => "sent", (error: Error) => error.message)
  await flush()
  abort.abort(new Error("stopped"))
  await flush()
  expect(await Promise.race([outcome, flush().then(() => "still open")])).toBe("stopped")
  expect(sent).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
  expect(added).toHaveBeenCalled()
  expect(removed).toHaveBeenCalled()
})

test("the read of a key has no limit of its own and still refuses when it fails", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  const { server, send } = await setup()
  server.raw.integration.connection.active.mockImplementation(locked)
  await expect(send()).rejects.toThrow("database is locked")
  expect(sent).not.toHaveBeenCalled()
})

test("a login connection that lost its login names the variable it does not use", async () => {
  vi.stubEnv("KIRO_API_KEY", KEY)
  connection = LOGIN
  const { send } = await setup()
  answer = async () => ({ type: "error", error: new Error("Not logged in. Run 'kiro-cli login' to authenticate.") })
  const [part] = await send() as Array<{ error: Error }>
  expect(part!.error.message).toMatch(/^Not logged in\. Run 'kiro-cli login'[\s\S]*KIRO_API_KEY is set[\s\S]*"opencode auth logout"/)
})

async function retried(message: string) {
  const input: RetryInput = { error: { type: "unknown", message }, decision: { retry: true, delay: 100 } }
  await createRetryGuard({ loadMatcher: async () => () => false }).decide(input)
  return input.decision.retry
}
