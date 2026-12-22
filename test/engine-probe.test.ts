import { listModels } from "kiro-acp-ai-provider"
import { beforeEach, expect, test, vi } from "vitest"
import { createEngineProbe } from "../src/server/engine"
import { flush, setupServer } from "./helpers/server-harness"

const clients: FakeClient[] = []
const earlyStops: FakeClient[] = []

class FakeClient {
  running = false
  settled = false
  resolve!: () => void
  reject!: (error: unknown) => void
  readonly started = new Promise<void>((resolve, reject) => {
    this.resolve = () => { this.settled = this.running = true; resolve() }
    this.reject = (error) => { this.settled = true; this.running = false; reject(error) }
  })
  start = vi.fn(() => this.started)
  stop = vi.fn(async () => {
    if (!this.running && !this.settled) earlyStops.push(this)
    this.running = false
  })
  isRunning = () => this.running
  getEngineStatus = () => ({ engine: "v3", selection: "default", ready: this.running && this.settled })
  constructor(readonly options: unknown) { clients.push(this) }
}

vi.mock("kiro-acp-ai-provider", () => ({
  ACPClient: function (options: unknown) { return new FakeClient(options) },
  createKiroAcp: vi.fn(), listModels: vi.fn(),
}))

const connection = (id: string) => ({ type: "credential", id, label: id, method: "oauth" })
const tick = async (ms = 25) => { await vi.advanceTimersByTimeAsync(ms); await flush() }
let log: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  clients.length = earlyStops.length = 0
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
  log = vi.spyOn(console, "error").mockImplementation(() => {})
  vi.mocked(listModels).mockReset().mockResolvedValue([])
})

test("the probe uses the listing's agent and directory", async () => {
  await setupServer()
  expect(clients.map((client) => client.options)).toEqual([{ cwd: "/project", agent: "kiro-acp-model-catalog" }])
  clients[0]!.resolve()
  await flush()
  expect(clients[0]!.stop).toHaveBeenCalledOnce()
  expect(listModels).toHaveBeenCalledExactlyOnceWith({ cwd: "/project", engine: "v3" })
})

test.each(["timeout", "logout", "account switch", "disposal"])("%s stops a starting probe before any listing", async (cause) => {
  const server = await setupServer({}, "/project", undefined, connection("old"))
  const [probe] = clients
  let cleanup: unknown
  if (cause === "timeout") await tick(60_000)
  if (cause === "disposal") cleanup = server.cleanup()
  if (cause === "logout" || cause === "account switch") {
    const next = cause === "logout" ? undefined : connection("new")
    server.raw.integration.connection.active.mockResolvedValue(next)
    server.credentialChanged()
  }
  await tick(100)
  expect(probe!.stop).not.toHaveBeenCalled()

  probe!.running = true
  await tick()
  expect(probe!.stop).toHaveBeenCalledOnce()
  expect(clients).toHaveLength(1)

  probe!.reject(new Error("Client stopped"))
  await tick()
  expect(probe!.stop).toHaveBeenCalledTimes(2)
  expect(earlyStops).toEqual([])
  expect(listModels).not.toHaveBeenCalled()
  expect(clients).toHaveLength(cause === "account switch" ? 2 : 1)
  await cleanup
  clients[1]?.resolve()
})

test("a probe that starts anyway after its deadline is stopped and never listed", async () => {
  await setupServer()
  await tick(60_000)
  clients[0]!.resolve()
  await tick()
  expect(clients[0]!.stop).toHaveBeenCalledOnce()
  expect(listModels).not.toHaveBeenCalled()
})

test("a start that moves on to the other engine after the first stop is stopped again", async () => {
  const probe = createEngineProbe()
  const outcome = expect(probe.run({ cwd: "/project" })).rejects.toMatchObject({ name: "AbortError" })
  await flush()
  const [client] = clients
  client!.running = true
  probe.cancel()
  await tick()
  expect(client!.stop).toHaveBeenCalledOnce()

  const next = probe.run({ cwd: "/project" })
  await tick(5_000)
  expect(clients).toHaveLength(1)
  client!.resolve()
  await outcome
  await flush()
  expect(client!.running).toBe(false)
  expect(clients).toHaveLength(2)
  clients[1]!.resolve()
  expect(await next).toMatchObject({ engine: "v3" })
  expect(log).not.toHaveBeenCalled()
})

test("a probe that does not stop in ten seconds is reported before another starts", async () => {
  const probe = createEngineProbe()
  void probe.run({ cwd: "/project" }).catch(() => {})
  await flush()
  const next = probe.run({ cwd: "/project" })
  await tick(9_999)
  expect(clients).toHaveLength(1)
  await tick(1)
  expect(log).toHaveBeenCalledExactlyOnceWith("[opencode-kiro] the previous engine probe is still stopping; starting another")
  clients[1]!.resolve()
  expect(await next).toMatchObject({ engine: "v3" })
  clients[0]!.resolve()
  await tick()
  expect(clients[0]!.stop).toHaveBeenCalledOnce()
})

test("cleanup returns after ten seconds and the late probe is still stopped", async () => {
  const server = await setupServer()
  const cleanup = Promise.resolve(server.cleanup())
  let done = false
  void cleanup.then(() => { done = true })
  await tick(9_999)
  expect(done).toBe(false)
  await tick(1)
  expect(done).toBe(true)
  expect(log).toHaveBeenCalledExactlyOnceWith("[opencode-kiro] an engine probe is still stopping")
  clients[0]!.resolve()
  await tick()
  expect(clients[0]!.stop).toHaveBeenCalledOnce()
  expect(clients[0]!.running).toBe(false)
  expect(earlyStops).toEqual([])
})

test("a credential check that finishes after cleanup starts nothing", async () => {
  const server = await setupServer({ discover: false })
  let active!: (value: { integrationID: string }) => void
  server.raw.integration.connection.active.mockReturnValue(new Promise((resolve) => { active = resolve }))
  server.credentialChanged()
  await flush()
  await server.cleanup()
  active({ integrationID: "kiro" })
  await flush()
  expect(clients).toEqual([])
  expect(listModels).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})
