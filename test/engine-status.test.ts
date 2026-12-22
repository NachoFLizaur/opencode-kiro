import type { Plugin } from "@opencode/plugin"
import { createKiroAcp, listModels, type KiroACPProvider } from "kiro-acp-ai-provider"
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
