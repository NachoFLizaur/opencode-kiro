import { createKiroAcp } from "kiro-acp-ai-provider"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { providerEditor, setupServer } from "./helpers/server-harness"

vi.mock("kiro-acp-ai-provider", () => ({
  createKiroAcp: vi.fn(), listModels: vi.fn(async () => []), verifyAuthAsync: vi.fn(), isKiroNotLoggedInError: vi.fn(),
}))

type Listener = (event: unknown) => unknown
interface FakeProvider { onStall?: ReturnType<typeof vi.fn>; listeners: Set<Listener>; shutdown(): Promise<void> }
let providers: FakeProvider[] = []
let withStalls = true

beforeEach(() => {
  providers = []
  withStalls = true
  vi.mocked(createKiroAcp).mockReset().mockImplementation(() => {
    const listeners = new Set<Listener>()
    const provider: FakeProvider = { listeners, shutdown: async () => {} }
    if (withStalls) provider.onStall = vi.fn((listener: Listener) => { listeners.add(listener); return () => { listeners.delete(listener) } })
    providers.push(provider)
    return provider as never
  })
})
afterEach(() => vi.restoreAllMocks())

/** Provider settings the plugin publishes for these options. */
function settingsOf(server: Awaited<ReturnType<typeof setupServer>>, own?: Record<string, unknown>) {
  const catalog = providerEditor()
  if (own) catalog.editor.update("kiro", (provider) => { provider.settings = own })
  server.transform(catalog.editor)
  return catalog.records.get("kiro")!.provider.settings!
}
const factoryStall = () => (vi.mocked(createKiroAcp).mock.lastCall![0] as { stall?: unknown }).stall
const start = (id: string, sessionId: string) => ({ id, sessionId, state: "start", notice: `notice ${id}`, since: 0 })

test.each([
  [undefined, undefined, true],
  [{ live: "tui" }, undefined, true],
  [{ live: "loud" }, undefined, true],
  [{ afterMs: 5_000 }, { afterMs: 5_000 }, true],
  [{ afterMs: 5_000, live: "tui" }, { afterMs: 5_000 }, true],
  [{ afterMs: 0, live: "tui" }, { afterMs: 0 }, true],
  [{ afterMs: -1, live: "tui" }, undefined, true],
  [{ live: "reasoning" }, { live: "reasoning" }, false],
  [{ afterMs: 5_000, live: "reasoning" }, { afterMs: 5_000, live: "reasoning" }, false],
  [{ live: "off" }, { live: "off" }, false],
])("option stall %j gives the SDK %j and takes stalls: %s", async (stall, expected, taken) => {
  const server = await setupServer(stall === undefined ? {} : { stall })
  await server.sdk(settingsOf(server))
  expect(factoryStall()).toEqual(expected)
  expect(providers[0]!.listeners.size).toBe(taken ? 1 : 0)
})

test.each([
  [{ live: "tui" }, undefined, true],
  [{ afterMs: 5_000, live: "tui" }, { afterMs: 5_000 }, true],
  [{ live: "reasoning" }, { live: "reasoning" }, false],
  [{ live: "off" }, { live: "off" }, false],
  [null, null, true],
])("the user's own provider setting stall %j gives the SDK %j and takes stalls: %s", async (stall, expected, taken) => {
  const server = await setupServer()
  await server.sdk(settingsOf(server, { stall }))
  expect(factoryStall()).toEqual(expected)
  expect(providers[0]!.listeners.size).toBe(taken ? 1 : 0)
})

test.each([
  [{ live: "tui" }, { live: "reasoning" }, undefined, true],
  [{ live: "tui" }, { afterMs: 5_000, live: "off" }, undefined, true],
  [{ afterMs: 5_000, live: "tui" }, { live: "off" }, { afterMs: 5_000 }, true],
  [{ live: "reasoning" }, { afterMs: 5_000, live: "off" }, { live: "reasoning" }, false],
  [{ live: "off" }, { afterMs: 5_000, live: "reasoning" }, { live: "off" }, false],
  [undefined, { live: "reasoning" }, { live: "reasoning" }, false],
  [undefined, { live: "tui" }, undefined, true],
])("option stall %j replaces the whole provider setting %j and gives the SDK %j and takes stalls: %s", async (stall, own, expected, taken) => {
  const server = await setupServer(stall === undefined ? {} : { stall })
  await server.sdk(settingsOf(server, { stall: own }))
  expect(factoryStall()).toEqual(expected)
  expect(providers[0]!.listeners.size).toBe(taken ? 1 : 0)
})

test("a provider shared by equal settings is subscribed once, and every provider is released on cleanup", async () => {
  const server = await setupServer()
  const settings = settingsOf(server)
  const first = await server.sdk(settings)
  expect(await server.sdk({ ...settings, stall: { live: "tui" } })).toBe(first)
  expect(await server.sdk({ ...settings, env: { A: "1" } })).not.toBe(first)
  expect(providers.map((provider) => provider.onStall!.mock.calls.length)).toEqual([1, 1])
  await server.cleanup()
  expect(providers.map((provider) => provider.listeners.size)).toEqual([0, 0])
})

test("an SDK without stall events works as before", async () => {
  withStalls = false
  const server = await setupServer()
  expect(await server.sdk(settingsOf(server))).toBe(providers.at(0))
  expect(providers).toHaveLength(1)
})

test("without an RPC on the host the SDK keeps its own notice", async () => {
  const server = await setupServer()
  await server.sdk(settingsOf(server))
  const [listener] = providers[0]!.listeners
  expect(await listener!(start("1", "ses_a"))).toBe(false)
})
