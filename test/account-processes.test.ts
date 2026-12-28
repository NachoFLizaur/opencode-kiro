import { execFile } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ACPClient, createKiroAcp, listModels, verifyAuthAsync, type KiroACPProvider } from "kiro-acp-ai-provider"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { createAisdkResources, registerAisdkHook } from "../src/server/aisdk"
import { STARTUP_CHECK_FAILED } from "../src/server/startup"
import { flush, onPlatform, providerEditor, setupServer, type HostAccount } from "./helpers/server-harness"

const probes: Array<Record<string, unknown>> = []

vi.mock("node:child_process", () => ({ execFile: vi.fn(() => ({ kill: vi.fn() })) }))
vi.mock("kiro-acp-ai-provider", () => ({
  ACPClient: class {
    constructor(options: Record<string, unknown>) { probes.push(options) }
    async start() {}
    async stop() {}
    getEngineStatus() { return { engine: "v3", selection: "default", ready: true } }
  },
  createKiroAcp: vi.fn(), listModels: vi.fn(), verifyAuthAsync: vi.fn(),
}))

const KEY = "made-up-key-a"
const OTHER = "made-up-key-b"
const LOGIN = { type: "credential", id: "login", label: "Kiro", method: "oauth" }
const STORED = { type: "credential", id: "stored", label: "Kiro 2", method: "key" }
const VARIABLE = { type: "env", name: "KIRO_API_KEY" }
const oauth = { type: "oauth", methodID: "kiro-cli-login", refresh: "", access: "kiro-cli", expires: 0 }
let log: ReturnType<typeof vi.spyOn>
let data: string
/** What a key gets besides itself on Linux. */
const place = () => ({ XDG_DATA_HOME: join(data, "opencode-kiro/api-key-home"), KIRO_RUNTIME_DIR: join(data, "kiro-cli/runtime") })

beforeEach(() => {
  onPlatform("linux")
  data = mkdtempSync(join(tmpdir(), "kiro-key-"))
  vi.stubEnv("XDG_DATA_HOME", data)
  for (const name of ["KIRO_HOME", "KIRO_RUNTIME_DIR"]) vi.stubEnv(name, undefined)
  probes.length = 0
  vi.stubEnv("KIRO_API_KEY", undefined)
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
  log = vi.spyOn(console, "error").mockImplementation(() => {})
  vi.mocked(execFile).mockClear()
  vi.mocked(verifyAuthAsync).mockReset().mockResolvedValue({ installed: true, authenticated: false })
  vi.mocked(listModels).mockReset().mockResolvedValue([])
  // No status from its own client, so a status probe follows the first finished request.
  vi.mocked(createKiroAcp).mockReset().mockImplementation(() => ({
    shutdown: vi.fn(async () => {}),
    getClient: () => ({ getEngineStatus: () => undefined }),
    languageModel: () => ({ doGenerate: async () => ({}) }),
  }) as unknown as KiroACPProvider)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(data, { recursive: true, force: true, maxRetries: 3 })
})

interface Case { server?: string; configured?: Record<string, string>; connection: unknown; apiKey: string }

/** Starts all four kinds of process for one connection and returns the environment each one got. */
async function processes({ server: variable, configured, connection, apiKey }: Case) {
  vi.stubEnv("KIRO_API_KEY", variable)
  const host: HostAccount = {
    resolve: async (item) => item === LOGIN ? oauth : { type: "key", key: item === VARIABLE ? variable : apiKey },
    configuredEnv: configured,
  }
  const listing = await setupServer({}, "/project", undefined, connection, host)
  const catalog = providerEditor()
  listing.transform(catalog.editor)
  const engine = probes.splice(0)

  const turns = await setupServer({ discover: false }, "/project", undefined, connection, host)
  // Registered again to read the provider cache and what a finished request hands to the status probe.
  const succeeded = vi.fn()
  const hooks = new Map<string, (event: unknown) => Promise<void>>()
  const resources = createAisdkResources()
  const context = { ...turns.raw, aisdk: { hook: async (name: string, hook: (event: unknown) => Promise<void>) => {
    hooks.set(name, hook)
    return { dispose: async () => {} }
  } } }
  const dispose = await registerAisdkHook(context as never, resources, { agent: "opencode", mcpTimeout: 45, discover: false },
    { observe: () => {}, succeeded })
  const options = { cwd: "/project", apiKey, ...(configured ? { env: configured } : {}) }
  const event = { model: { modelID: "model-a" }, package: "kiro-acp-ai-provider", options, sdk: undefined, language: undefined as unknown }
  await hooks.get("sdk")!(event)
  await hooks.get("language")!(event)
  await (event.language as { doGenerate(options: object): Promise<unknown> }).doGenerate({ prompt: [] })
  const cacheKeys = [...resources.cache.keys()]
  await dispose()

  return {
    engine,
    listing: vi.mocked(listModels).mock.calls[0]![0] as Record<string, unknown>,
    status: succeeded.mock.calls[0]![1] as Record<string, unknown>,
    provider: vi.mocked(createKiroAcp).mock.calls[0]![0] as Record<string, unknown>,
    shown: JSON.stringify([catalog.records.get("kiro"), cacheKeys, log.mock.calls, event.options.env]),
    cacheKeys,
  }
}

const KINDS = ["listing", "status", "provider"] as const

test.each<[string, Case, Record<string, string>]>([
  ["the variable", { server: KEY, connection: VARIABLE, apiKey: KEY }, { KIRO_API_KEY: KEY }],
  ["a pasted key", { connection: STORED, apiKey: KEY }, { KIRO_API_KEY: KEY }],
  ["a pasted key over the server's variable", { server: OTHER, connection: STORED, apiKey: KEY }, { KIRO_API_KEY: KEY }],
  ["a pasted key over a configured one", { configured: { HOME: "/kiro", KIRO_API_KEY: OTHER }, connection: STORED, apiKey: KEY },
    { HOME: "/kiro", KIRO_API_KEY: KEY }],
  ["a login with the variable in the server", { server: KEY, connection: LOGIN, apiKey: "kiro-cli" }, { KIRO_API_KEY: "" }],
  ["a login with the variable only in the configured env",
    { configured: { HOME: "/kiro", KIRO_API_KEY: KEY }, connection: LOGIN, apiKey: "kiro-cli" }, { HOME: "/kiro", KIRO_API_KEY: "" }],
])("every process gets the account of %s", async (_name, input, env) => {
  const started = await processes(input)
  const expected = env.KIRO_API_KEY ? { ...env, ...place() } : env
  for (const kind of KINDS) expect(started[kind].env, kind).toEqual(expected)
  // For a key, listing the models finds the engine itself.
  expect(started.engine.map(({ env }) => env)).toEqual(expected === env ? [env] : [])
  expect(started.listing.engine).toBe(expected === env ? "v3" : undefined)
  expect(existsSync(place().XDG_DATA_HOME)).toBe(expected !== env)
  if (!input.configured) expect(started.shown).not.toContain(KEY)
  expect(started.cacheKeys).toHaveLength(1)
  expect(started.cacheKeys[0]).not.toMatch(/made-up-key/)
  if (expected !== env) for (const path of Object.values(place())) expect(started.cacheKeys[0]).toContain(JSON.stringify(path))
})

test.each([undefined, { HOME: "/kiro" }])("a login without the variable changes no argument (configured env %j)", async (configured) => {
  const started = await processes({ configured, connection: LOGIN, apiKey: "kiro-cli" })
  expect(started.engine).toStrictEqual([{ cwd: "/project", agent: "kiro-acp-model-catalog" }])
  expect(started.listing).toStrictEqual({ cwd: "/project", engine: "v3" })
  expect(started.status).toStrictEqual({ cwd: "/project", env: configured })
  expect(started.provider).toStrictEqual({
    cwd: "/project", agent: "opencode", clientInfo: { name: "opencode-kiro", version: expect.any(String) },
    ...(configured ? { env: configured } : {}),
  })
})

test("a finished request on a pasted key starts its status probe with that key", async () => {
  const server = await setupServer({ discover: false }, "/project", undefined, STORED, { resolve: async () => ({ type: "key", key: KEY }) })
  const options = { cwd: "/project", apiKey: KEY }
  const language = await server.language(await server.sdk(options), undefined, options) as { doGenerate(options: object): Promise<unknown> }
  await language.doGenerate({ prompt: [] })
  await vi.advanceTimersByTimeAsync(5_000)
  await flush()
  expect(probes).toEqual([{ cwd: "/project", env: { KIRO_API_KEY: KEY, ...place() }, agent: "kiro-acp-model-catalog" }])
})

test("each key has its own provider, and a login another", async () => {
  let connection: unknown = STORED
  let key = KEY
  const server = await setupServer({ discover: false }, "/project", undefined, () => connection,
    { resolve: async () => ({ type: "key", key }) })
  const first = await server.sdk({ apiKey: KEY })
  expect(await server.sdk({ apiKey: KEY })).toBe(first)
  key = OTHER
  const second = await server.sdk({ apiKey: OTHER })
  connection = LOGIN
  const third = await server.sdk({ apiKey: "kiro-cli" })
  expect(new Set([first, second, third]).size).toBe(3)
  expect(vi.mocked(createKiroAcp).mock.calls.map(([settings]) => settings?.env)).toEqual([
    { KIRO_API_KEY: KEY, ...place() }, { KIRO_API_KEY: OTHER, ...place() }, undefined,
  ])
})

test("a pasted key that reads like the login's marker is used as a key", async () => {
  const server = await setupServer({ discover: false }, "/project", undefined, STORED, { resolve: async () => ({ type: "key", key: "kiro-cli" }) })
  const options = { cwd: "/project", apiKey: "kiro-cli" }
  const language = await server.language(await server.sdk(options), undefined, options) as { doGenerate(options: object): Promise<unknown> }
  await language.doGenerate({ prompt: [] })
  expect(vi.mocked(createKiroAcp).mock.calls[0]![0]!.env).toEqual({ KIRO_API_KEY: "kiro-cli", ...place() })
})

test("a configured apiKey without a connection does not become the account", async () => {
  const server = await setupServer({ discover: false }, "/project", undefined, null, { configuredApiKey: KEY })
  await server.sdk({ cwd: "/project", apiKey: KEY })
  expect(vi.mocked(createKiroAcp).mock.calls[0]![0]).not.toHaveProperty("env")
  expect(JSON.stringify(vi.mocked(createKiroAcp).mock.calls)).not.toContain(KEY)
})

test("a variable with another name starts no process, sends nothing and ends discovery with its reason", async () => {
  const server = await setupServer({}, "/project", undefined, { type: "env", name: "TEAM_KEY" }, { resolve: async () => ({ type: "key", key: KEY }) })
  expect(probes).toEqual([])
  expect(listModels).not.toHaveBeenCalled()
  expect(vi.getTimerCount(), "no retry is scheduled").toBe(0)
  expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("only from KIRO_API_KEY"))
  await expect(server.sdk({ apiKey: KEY })).rejects.toThrow("only from KIRO_API_KEY")
  expect(createKiroAcp).not.toHaveBeenCalled()
})

test("a login imported from OpenCode 1 starts the login's processes, before and after a restart, and shows its token nowhere", async () => {
  const imported = { type: "credential", id: "imported", label: "Kiro", method: "oauth" }
  const options = { cwd: "/project", apiKey: "old-token" }
  vi.mocked(listModels).mockResolvedValue([{ modelId: "model-a", name: "A", runtimeEfforts: [] }])
  for (let start = 0; start < 2; start++) {
    const server = await setupServer({}, "/project", undefined, imported, { resolve: async () => ({ ...oauth, access: "old-token" }) })
    const language = await server.language(await server.sdk(options), undefined, options) as { doGenerate(options: object): Promise<unknown> }
    expect(await language.doGenerate({ prompt: [] })).toEqual({})
    await server.cleanup()
  }
  expect(vi.mocked(createKiroAcp).mock.calls.map(([settings]) => settings?.env)).toEqual([undefined, undefined])
  expect(verifyAuthAsync).not.toHaveBeenCalled()
  expect(existsSync(place().XDG_DATA_HOME)).toBe(false)
  expect(JSON.stringify([log.mock.calls, probes, vi.mocked(listModels).mock.calls, vi.mocked(createKiroAcp).mock.calls])).not.toContain("old-token")
})

test("a blank variable starts no process and ends discovery with its reason", async () => {
  vi.stubEnv("KIRO_API_KEY", "  ")
  const server = await setupServer({}, "/project", undefined, VARIABLE, { resolve: async () => ({ type: "key", key: "  " }) })
  expect(probes).toEqual([])
  expect(listModels).not.toHaveBeenCalled()
  expect(vi.getTimerCount(), "no retry is scheduled").toBe(0)
  expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("API key is blank"))
  await expect(server.sdk({ apiKey: "  " })).rejects.toThrow(STARTUP_CHECK_FAILED)
  expect(createKiroAcp).not.toHaveBeenCalled()
})

test("a key that is read only after a switch to the login starts no process", async () => {
  let read!: (value: unknown) => void
  const server = await setupServer({}, "/project", undefined, STORED, { resolve: () => new Promise((resolve) => { read = resolve }) })
  expect(probes).toEqual([])
  server.raw.integration.connection.active.mockResolvedValue(LOGIN)
  server.credentialChanged()
  await flush()
  read({ type: "key", key: KEY })
  await flush()
  expect(probes).toEqual([{ cwd: "/project", agent: "kiro-acp-model-catalog" }])
  expect(listModels).toHaveBeenCalledExactlyOnceWith({ cwd: "/project", engine: "v3" })
})

test("an account change during the provider lookup leaves only the new account's run", async () => {
  const server = await setupServer({}, "/project", undefined, LOGIN, { resolve: async () => ({ type: "key", key: KEY }), configuredEnv: {} })
  probes.length = 0
  vi.mocked(listModels).mockClear()
  let started!: () => void
  vi.spyOn(ACPClient.prototype, "start").mockReturnValue(new Promise<never>((resolve) => { started = resolve as () => void }))
  const stop = vi.spyOn(ACPClient.prototype, "stop")
  let found!: (value: { data: { settings: { env: Record<string, string> } } }) => void
  const { get } = server.raw.provider as unknown as { get: ReturnType<typeof vi.fn> }
  get.mockReturnValueOnce(new Promise((resolve) => { found = resolve }))

  server.raw.integration.connection.active.mockResolvedValue(STORED)
  server.credentialChanged()
  await flush()
  server.raw.integration.connection.active.mockResolvedValue(LOGIN)
  server.credentialChanged()
  await flush()
  expect(probes).toHaveLength(1)
  found({ data: { settings: { env: {} } } })
  await flush()

  expect(probes).toEqual([{ cwd: "/project", agent: "kiro-acp-model-catalog" }])
  expect(stop).not.toHaveBeenCalled()
  started()
  await flush()
  expect(listModels).toHaveBeenCalledExactlyOnceWith({ cwd: "/project", engine: "v3" })
})

test("a run whose check outlives a switch to the login does not disturb the login's run", async () => {
  let checked!: (status: { installed: boolean; authenticated: boolean }) => void
  vi.mocked(verifyAuthAsync).mockReturnValueOnce(new Promise((resolve) => { checked = resolve }))
  const server = await setupServer({}, "/project", undefined, STORED, { resolve: async () => ({ type: "key", key: KEY }) })
  let started!: () => void
  vi.spyOn(ACPClient.prototype, "start").mockReturnValue(new Promise<never>((resolve) => { started = resolve as () => void }))
  const stop = vi.spyOn(ACPClient.prototype, "stop")
  server.raw.integration.connection.active.mockResolvedValue(LOGIN)
  server.credentialChanged()
  await flush()
  expect(probes).toHaveLength(1)
  checked({ installed: true, authenticated: false })
  await flush()
  expect(probes).toEqual([{ cwd: "/project", agent: "kiro-acp-model-catalog" }])
  expect(stop).not.toHaveBeenCalled()
  started()
  await flush()
  expect(listModels).toHaveBeenCalledExactlyOnceWith({ cwd: "/project", engine: "v3" })
})

test("a login connection without a stored login is refused and never uses the server's key", async () => {
  vi.stubEnv("KIRO_API_KEY", KEY)
  vi.mocked(listModels).mockRejectedValue(new Error("Not logged in. Run 'kiro-cli login'"))
  const server = await setupServer({}, "/project", undefined, LOGIN)
  expect(vi.getTimerCount(), "no retry is scheduled").toBe(0)
  const options = { cwd: "/project", apiKey: "kiro-cli" }
  const language = await server.language(await server.sdk(options), undefined, options) as { doGenerate(options: object): Promise<unknown> }
  await expect(language.doGenerate({})).rejects.toThrow("Not logged in")
  const env = { KIRO_API_KEY: "" }
  expect(probes).toEqual(Array(2).fill({ cwd: "/project", env, agent: "kiro-acp-model-catalog" }))
  expect(vi.mocked(listModels).mock.calls).toEqual(Array(2).fill([{ cwd: "/project", engine: "v3", env }]))
  expect(vi.mocked(createKiroAcp).mock.calls[0]![0]!.env).toEqual(env)
  expect(JSON.stringify(log.mock.calls)).not.toContain(KEY)
})

async function login(server?: string, configuredEnv?: Record<string, string>) {
  vi.stubEnv("KIRO_API_KEY", server)
  const host = await setupServer({ discover: false }, "/project", undefined, null, { configuredEnv })
  const attempt = await host.connectMethods()[0]!.authorize!({})
  const cancelled = expect(attempt.callback).rejects.toThrow(/cancelled/)
  await vi.advanceTimersByTimeAsync(2_000)
  await host.cleanup()
  await cancelled
  expect(execFile).toHaveBeenCalledOnce()
  return { checks: vi.mocked(verifyAuthAsync).mock.calls, spawn: vi.mocked(execFile).mock.calls[0] as unknown[] }
}

const spawnOptions = { shell: false, windowsHide: true }

test.each<[string, string | undefined, Record<string, string> | undefined, Record<string, string>]>([
  ["server", KEY, undefined, { KIRO_API_KEY: "" }],
  ["server, with other configured entries", KEY, { HOME: "/kiro" }, { HOME: "/kiro", KIRO_API_KEY: "" }],
  ["configured env", undefined, { HOME: "/kiro", KIRO_API_KEY: KEY }, { HOME: "/kiro", KIRO_API_KEY: "" }],
])("logging in ignores a key in the %s", async (_where, server, configured, env) => {
  const { checks, spawn } = await login(server, configured)
  expect(checks).toEqual([[{ env }], [{ env }]])
  expect(spawn).toEqual(["kiro-cli", ["login"], { ...spawnOptions, env: { ...process.env, ...env } }])
})

test.each([undefined, { HOME: "/kiro" }])("logging in without the variable is unchanged (configured env %j)", async (configured) => {
  const { checks, spawn } = await login(undefined, configured)
  expect(checks).toStrictEqual([[], []])
  expect(spawn).toStrictEqual(["kiro-cli", ["login"], spawnOptions])
})
