import type { Plugin } from "@opencode/plugin"
import { createKiroAcp, listModels, type KiroACPProvider } from "kiro-acp-ai-provider"
import { beforeEach, expect, test, vi } from "vitest"
import { ENGINE_RPC } from "../src/engine-rpc"
import { flush, setupServer } from "./helpers/server-harness"

const probes: Array<{ stop: ReturnType<typeof vi.fn>; options: unknown }> = []
let probed: Record<string, unknown>

vi.mock("kiro-acp-ai-provider", () => ({
  ACPClient: function (options: unknown) {
    const probe = { options, start: async () => {}, stop: vi.fn(async () => {}), isRunning: () => true,
      getEngineStatus: () => probed }
    probes.push(probe)
    return probe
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
