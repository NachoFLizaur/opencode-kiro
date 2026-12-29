import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createKiroAcp, listModels, verifyAuthAsync, type AuthStatus, type KiroACPProvider } from "kiro-acp-ai-provider"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { KEY_REJECTED, NO_MODEL_LIST, PRIVATE_DIRECTORY, SEPARATE_LOGIN } from "../src/server/startup"
import { flush, onPlatform, setupServer } from "./helpers/server-harness"

vi.mock("kiro-acp-ai-provider", () => ({ createKiroAcp: vi.fn(), listModels: vi.fn(), verifyAuthAsync: vi.fn() }))

const KEY = "made-up-key-a"
const LOGIN = { type: "credential", id: "login", label: "Kiro", method: "oauth" }
const STORED = { type: "credential", id: "stored", label: "Kiro 2", method: "key" }
const out: AuthStatus = { installed: true, authenticated: false }
const found: AuthStatus = { installed: true, authenticated: true }
const models = [{ modelId: "model-a", name: "A", runtimeEfforts: [] }]
const noList = () => Object.assign(new Error("Kiro sent no model list"), { data: { reason: "model-options-unavailable" } })
const rejected = () => Object.assign(new Error("The API key was rejected"), { data: { reason: "api-key-rejected" } })
let log: ReturnType<typeof vi.spyOn>

let data: string

beforeEach(() => {
  onPlatform("linux")
  data = mkdtempSync(join(tmpdir(), "kiro-key-"))
  vi.stubEnv("XDG_DATA_HOME", data)
  for (const name of ["KIRO_API_KEY", "KIRO_HOME", "KIRO_RUNTIME_DIR"]) vi.stubEnv(name, undefined)
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
  log = vi.spyOn(console, "error").mockImplementation(() => {})
  vi.mocked(verifyAuthAsync).mockReset().mockResolvedValue(out)
  vi.mocked(listModels).mockReset().mockResolvedValue(models)
  vi.mocked(createKiroAcp).mockReset().mockImplementation(() => ({
    shutdown: async () => {}, languageModel: () => ({ doGenerate: async () => "answered" }),
  }) as unknown as KiroACPProvider)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(data, { recursive: true, force: true, maxRetries: 3 })
})

async function setup(connection: unknown = STORED, configuredEnv?: Record<string, string>) {
  const server = await setupServer({ engine: "v3" }, "/project", undefined, connection,
    { resolve: async (item) => item === LOGIN ? { type: "oauth" } : { type: "key", key: KEY }, configuredEnv })
  async function send() {
    const options = { cwd: "/project", apiKey: connection === LOGIN ? "kiro-cli" : KEY }
    const language = await server.language(await server.sdk(options), undefined, options) as { doGenerate(options: object): Promise<unknown> }
    return language.doGenerate({ prompt: [] }).then((value) => value, (error: Error) => error.message)
  }
  return { server, send }
}

test("listing a key's models starts with the check in the environment it will use", async () => {
  const { send } = await setup(STORED, { HOME: "/kiro" })
  const env = { HOME: "/kiro", XDG_DATA_HOME: join(data, "opencode-kiro/api-key-home"), KIRO_RUNTIME_DIR: join(data, "kiro-cli/runtime") }
  expect(verifyAuthAsync).toHaveBeenCalledExactlyOnceWith({ fresh: true, env: { ...env, KIRO_API_KEY: "" } })
  expect(listModels).toHaveBeenCalledExactlyOnceWith({ cwd: "/project", engine: "v3", env: { ...env, KIRO_API_KEY: KEY } })
  expect(await send()).toBe("answered")
})

test("a stored login lists nothing and refuses waiting messages; the next one is checked again", async () => {
  let answer!: (status: AuthStatus) => void
  vi.mocked(verifyAuthAsync).mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
  const { send } = await setup()
  const waiting = send()
  await flush()
  answer(found)
  expect(await waiting).toBe(SEPARATE_LOGIN)
  expect(listModels).not.toHaveBeenCalled()
  expect(vi.getTimerCount(), "no retry is scheduled").toBe(0)
  expect(await send()).toBe("answered")
  expect(listModels).toHaveBeenCalledOnce()
})

test("a configured home that discovery saw too late still decides where a turn finds its sessions", async () => {
  onPlatform("darwin")
  vi.stubEnv("HOME", data)
  const { server } = await setup()
  expect(vi.mocked(listModels).mock.calls[0]![0]).toMatchObject({ env: { KIRO_HOME: join(data, ".kiro") } })
  const options = { cwd: "/project", apiKey: KEY, env: { HOME: "/kiro" } }
  const language = await server.language(await server.sdk(options), undefined, options) as { doGenerate(options: object): Promise<unknown> }
  await language.doGenerate({ prompt: [] })
  const env = { HOME: join(data, "opencode-kiro/api-key-home"), KIRO_HOME: join("/kiro", ".kiro") }
  expect(vi.mocked(createKiroAcp).mock.calls[0]![0]!.env).toMatchObject(env)
  expect(vi.mocked(verifyAuthAsync).mock.lastCall![0]!.env, "the check looks where the turn runs").toMatchObject(env)
})

test("no answer about a login is tried again", async () => {
  vi.mocked(verifyAuthAsync).mockResolvedValueOnce({ ...out, inconclusive: true })
  const { send } = await setup()
  const waiting = send()
  await flush()
  expect(listModels).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(5_000)
  await flush()
  expect(await waiting).toBe("answered")
})

test("a list that comes with the second attempt answers the waiting message", async () => {
  vi.mocked(listModels).mockRejectedValueOnce(noList())
  const { send } = await setup()
  const waiting = send()
  await flush()
  expect(vi.getTimerCount(), "the message waits for the retry").toBeGreaterThan(0)
  await vi.advanceTimersByTimeAsync(5_000)
  await flush()
  expect(await waiting).toBe("answered")
  expect(listModels).toHaveBeenCalledTimes(2)
})

test.each([["a key", STORED], ["a login", LOGIN]])("without any list a message of %s is sent at the end of its wait", async (_name, connection) => {
  vi.mocked(listModels).mockImplementation(async () => { throw noList() })
  const { send } = await setup(connection)
  let result: unknown
  void send().then((value) => { result = value })
  await flush()
  await vi.advanceTimersByTimeAsync(59_999)
  await flush()
  expect(result).toBeUndefined()
  await vi.advanceTimersByTimeAsync(1)
  await flush()
  expect(result).toBe("answered")
  expect(listModels).toHaveBeenCalledTimes(3)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(listModels, "after 5, 20 and 60 seconds").toHaveBeenCalledTimes(4)
  expect(vi.getTimerCount()).toBe(0)
})

test("a list that is known stays in use while a later one is slow, until Kiro rejects the key", async () => {
  const { server, send } = await setup()
  expect(await send()).toBe("answered")
  vi.mocked(listModels).mockRejectedValueOnce(noList())
  server.credentialChanged()
  await flush()
  expect(await send()).toBe("answered")
  vi.mocked(listModels).mockRejectedValue(rejected())
  await vi.advanceTimersByTimeAsync(5_000)
  await flush()
  expect(vi.getTimerCount(), "no further retry").toBe(0)
  expect(await send()).toBe(KEY_REJECTED)
})

test("a private directory that cannot be used starts nothing and fails for good", async () => {
  // A file cannot hold the directory on any system.
  writeFileSync(join(data, "file"), "")
  vi.stubEnv("XDG_DATA_HOME", join(data, "file"))
  await setup()
  expect(verifyAuthAsync).not.toHaveBeenCalled()
  expect(listModels).not.toHaveBeenCalled()
  expect(vi.getTimerCount(), "no retry is scheduled").toBe(0)
  expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(PRIVATE_DIRECTORY))
})

test.each([
  ["the SDK's reason", () => rejected()],
  ["v3's own error", () => Object.assign(new Error("Kiro's own words"), { data: { errorType: "TokenInvalidError" } })],
])("a rejected key fails the waiting message at once, after one attempt: %s", async (_name, error) => {
  let fail!: (error: Error) => void
  vi.mocked(listModels).mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject }))
  const { send } = await setup()
  const waiting = send()
  await flush()
  fail(error())
  expect(await waiting).toBe(KEY_REJECTED)
  expect(vi.getTimerCount()).toBe(0)
  expect(listModels).toHaveBeenCalledOnce()
  expect(JSON.stringify(log.mock.calls)).not.toContain(KEY)
})

test("a login's missing list keeps every retry, and no check runs", async () => {
  vi.mocked(listModels).mockImplementation(async () => { throw noList() })
  await setup(LOGIN)
  for (const delay of [5_000, 20_000, 60_000]) await vi.advanceTimersByTimeAsync(delay)
  expect(listModels).toHaveBeenCalledTimes(4)
  expect(log.mock.calls.flat().join("\n")).not.toContain("API key")
  expect(verifyAuthAsync).not.toHaveBeenCalled()
})

test("a login connection without a login names the unused variable and is not retried", async () => {
  vi.stubEnv("KIRO_API_KEY", KEY)
  vi.mocked(listModels).mockRejectedValue(new Error("Not logged in. Run 'kiro-cli login' to authenticate."))
  const { send } = await setup(LOGIN)
  expect(vi.getTimerCount()).toBe(0)
  expect(await send()).toMatch(/^Not logged in\.[\s\S]*KIRO_API_KEY is set[\s\S]*"opencode auth logout"/)
})
