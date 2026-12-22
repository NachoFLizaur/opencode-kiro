import type { Plugin } from "@opencode/plugin"
import { ACPClient, createKiroAcp, listModels, type KiroACPProvider } from "kiro-acp-ai-provider"
import { beforeEach, expect, test, vi } from "vitest"
import { ENGINE_RPC } from "../src/engine-rpc"
import { flush, setupServer } from "./helpers/server-harness"

const probes: Array<{ stop: ReturnType<typeof vi.fn>; options: unknown }> = []
let probed: Record<string, unknown>

vi.mock("kiro-acp-ai-provider", () => ({
  ACPClient: class {
    stop = vi.fn(async () => {})
    constructor(readonly options: unknown) { probes.push(this) }
    async start() {}
    isRunning() { return true }
    getEngineStatus() { return probed }
  },
  createKiroAcp: vi.fn(), listModels: vi.fn(),
}))

const v3 = { engine: "v3", selection: "default", ready: true }
const v2 = { engine: "v2", selection: "default", ready: true, fallbackReason: "unsupported flag" }
let main: Record<string, unknown>
let client: { getEngineStatus?: () => unknown }
let fail: Error | undefined

beforeEach(() => {
  probes.length = 0
  probed = v3
  main = { ...v3, ready: false }
  client = { getEngineStatus: () => main }
  fail = undefined
  vi.spyOn(console, "error").mockImplementation(() => {})
  vi.mocked(listModels).mockReset().mockResolvedValue([{ modelId: "model-a", name: "A", runtimeEfforts: [] }])
  vi.mocked(createKiroAcp).mockReset().mockImplementation(() => ({
    getClient: () => client,
    languageModel: () => ({ async doGenerate() { if (fail) throw fail; return { text: "ok" } } }),
    shutdown: vi.fn(async () => {}),
  }) as unknown as KiroACPProvider)
})

async function setup(options: Record<string, unknown> = {}) {
  let status!: () => Promise<unknown>
  const emit = vi.fn(async () => {})
  const rpc = { register: async (definition: unknown, handlers: { status(): Promise<unknown> }) => {
    if (definition === ENGINE_RPC) status = handlers.status
    return { dispose: async () => {}, events: { emit: definition === ENGINE_RPC ? emit : async () => {} } }
  } } as unknown as Plugin.Context["rpc"]
  const server = await setupServer(options, "/project", rpc)
  const settings = { cwd: "/project", env: { KIRO_PROFILE: "work" } }
  const language = await server.language(await server.sdk(settings), undefined, settings) as { doGenerate(input: object): Promise<unknown> }
  return { server, emit, status: () => status(), call: () => language.doGenerate({}) }
}

test("the status clears once the provider's process has stopped", async () => {
  const { call, status } = await setup()
  main = v2
  await call()
  expect(await status()).toEqual(v2)
  main = { ...v2, ready: false }
  expect(await status()).toBeNull()
  main = v2
  await call()
  expect(await status()).toEqual(v2)
})

test("discovery reports cannot replace the status of a running provider", async () => {
  const { server, call, status, emit } = await setup()
  main = v2
  await call()
  server.credentialChanged()
  await flush()
  expect(probes).toHaveLength(2)
  expect(await status()).toEqual(v2)
  expect(emit).toHaveBeenLastCalledWith("changed", v2)
  main = { ...v2, ready: false }
  server.credentialChanged()
  await flush()
  expect(await status()).toEqual(v3)
})

const explicit = { engine: "v3", selection: "explicit", ready: true }

test("an explicit engine is reported after its models were listed, not before", async () => {
  let listed!: (models: []) => void
  vi.mocked(listModels).mockReturnValue(new Promise((resolve) => { listed = resolve }))
  const { status } = await setup({ engine: "v3" })
  expect(await status()).toBeNull()
  listed([])
  await flush()
  expect(await status()).toEqual(explicit)
  expect(probes).toEqual([])
})

test("an explicit engine is not reported after a failed listing", async () => {
  vi.mocked(listModels).mockRejectedValue(new Error("Kiro v3 unavailable: unsupported flag"))
  const { status } = await setup({ engine: "v3" })
  expect(await status()).toBeNull()
})

test("an explicit engine is reported after a successful call without tools", async () => {
  const { call, status } = await setup({ engine: "v3", discover: false })
  fail = new Error("not logged in")
  await expect(call()).rejects.toBe(fail)
  expect(await status()).toBeNull()
  fail = undefined
  await call()
  expect(await status()).toEqual(explicit)
  expect(probes).toEqual([])
})

test("an SDK without engine status claims no engine", async () => {
  client = {}
  const { call, status } = await setup({ engine: "v3", discover: false })
  await call()
  expect(await status()).toBeNull()
})

const fakeTimers = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
const probeOptions = { cwd: "/project", env: { KIRO_PROFILE: "work" }, agent: "kiro-acp-model-catalog" }

test("without discovery, calls without tools show the default engine after a single probe", async () => {
  fakeTimers()
  probed = v2
  const { call, status } = await setup({ discover: false })
  fail = new Error("not logged in")
  await expect(call()).rejects.toBe(fail)
  await vi.advanceTimersByTimeAsync(5_000)
  expect(probes).toEqual([])
  fail = undefined
  await call()
  await call()
  await vi.advanceTimersByTimeAsync(4_999)
  expect(probes).toEqual([])
  await vi.advanceTimersByTimeAsync(1)
  await flush()
  expect(await status()).toEqual(v2)
  await call()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(probes.map(({ options }) => options)).toEqual([probeOptions])
  expect(probes[0]!.stop).toHaveBeenCalledOnce()
  expect(listModels).not.toHaveBeenCalled()
})

test("a failed status probe is tried again after a later successful call, one at a time", async () => {
  fakeTimers()
  const { call, status } = await setup({ discover: false })
  let reject!: (error: unknown) => void
  const start = vi.spyOn(ACPClient.prototype, "start").mockImplementationOnce(() => new Promise((_resolve, no) => { reject = no }))
  await call()
  await vi.advanceTimersByTimeAsync(5_000)
  await flush()
  expect(probes).toHaveLength(1)
  await call()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(probes).toHaveLength(1)
  reject(new Error("kiro-cli exited"))
  await flush()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(probes).toHaveLength(1)
  expect(await status()).toBeNull()

  await call()
  await call()
  await vi.advanceTimersByTimeAsync(5_000)
  await flush()
  expect(await status()).toEqual(v3)
  expect(start).toHaveBeenCalledTimes(2)
})

test("a status probe that keeps failing stops after three attempts", async () => {
  fakeTimers()
  const { call } = await setup({ discover: false })
  vi.spyOn(ACPClient.prototype, "start").mockRejectedValue(new Error("kiro-cli exited"))
  for (let i = 0; i < 6; i++) {
    await call()
    await vi.advanceTimersByTimeAsync(5_000)
    await flush()
  }
  expect(probes).toHaveLength(3)
})

test.each(["the provider became ready", "Kiro was signed out", "cleanup ran"])("no status probe starts once %s", async (reason) => {
  fakeTimers()
  const { server, call, status } = await setup({ discover: false })
  await call()
  if (reason === "the provider became ready") main = v2
  if (reason === "Kiro was signed out") server.raw.integration.connection.active.mockResolvedValue(undefined)
  if (reason === "cleanup ran") await server.cleanup()
  await vi.advanceTimersByTimeAsync(5_000)
  await flush()
  expect(probes).toEqual([])
  expect(await status()).toEqual(reason === "the provider became ready" ? v2 : null)
})

test("with discovery on, calls start no extra probe", async () => {
  fakeTimers()
  const { call, status } = await setup()
  main = v3
  await call()
  main = { ...v3, ready: false }
  await call()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(await status()).toBeNull()
  expect(probes).toHaveLength(1)
})

test.each(["logout", "cleanup"])("%s stops a running status probe without an error", async (reason) => {
  fakeTimers()
  let running = false
  let settle!: () => void
  const stop = vi.fn(async () => { running = false; settle() })
  vi.spyOn(ACPClient.prototype, "start").mockImplementation(() => {
    running = true
    return new Promise((_resolve, reject) => { settle = () => reject(new Error("Client stopped")) })
  })
  vi.spyOn(ACPClient.prototype, "isRunning").mockImplementation(() => running)
  const { server, call, status } = await setup({ discover: false })
  await call()
  await vi.advanceTimersByTimeAsync(5_000)
  await flush()
  probes[0]!.stop = stop
  if (reason === "cleanup") await server.cleanup()
  else {
    server.raw.integration.connection.active.mockResolvedValue(undefined)
    server.credentialChanged()
    await flush()
  }
  expect(stop).toHaveBeenCalledTimes(2)
  expect(await status()).toBeNull()
  expect(console.error).not.toHaveBeenCalled()
})
