import { listModels } from "kiro-acp-ai-provider"
import { beforeEach, expect, test, vi } from "vitest"
import { createEngineProbe } from "../src/server/engine"
import { flush, setupServer } from "./helpers/server-harness"

const clients: FakeClient[] = []
let exit: Promise<void>
let exited!: () => void
let failExit!: (error: unknown) => void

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
  stop = vi.fn(() => {
    if (!this.settled) this.reject(new Error("Client stopped"))
    this.running = false
    return exit
  })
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
  clients.length = 0
  exit = new Promise((resolve, reject) => { exited = resolve; failExit = reject })
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
  log = vi.spyOn(console, "error").mockImplementation(() => {})
  vi.mocked(listModels).mockReset().mockResolvedValue([])
})

test("models are listed with the probe's engine while its process is still exiting", async () => {
  await setupServer()
  expect(clients.map((client) => client.options)).toEqual([{ cwd: "/project", agent: "kiro-acp-model-catalog" }])
  expect(listModels).not.toHaveBeenCalled()
  clients[0]!.resolve()
  await flush()
  expect(clients[0]!.stop).toHaveBeenCalledOnce()
  expect(listModels).toHaveBeenCalledExactlyOnceWith({ cwd: "/project", engine: "v3" })
  exited()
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
  await flush()
  expect(probe!.stop).toHaveBeenCalledOnce()
  expect(listModels).not.toHaveBeenCalled()
  expect(clients).toHaveLength(cause === "account switch" ? 2 : 1)
  exited()
  await cleanup
})

test("a cancelled probe rejects at once, and the next one does not wait for its process to exit", async () => {
  const probe = createEngineProbe()
  const outcome = expect(probe.run({ cwd: "/project" })).rejects.toMatchObject({ name: "AbortError" })
  await flush()
  probe.cancel()
  await outcome
  const next = probe.run({ cwd: "/project" })
  await flush()
  expect(clients).toHaveLength(2)
  clients[1]!.resolve()
  expect(await next).toMatchObject({ engine: "v3" })
  expect(clients.map((client) => client.stop.mock.calls.length)).toEqual([1, 1])
  expect(log).not.toHaveBeenCalled()
})

test("a cancellation in the same step as the start's result still rejects", async () => {
  const probe = createEngineProbe()
  const outcome = expect(probe.run({ cwd: "/project" })).rejects.toMatchObject({ name: "AbortError" })
  await flush()
  clients[0]!.resolve()
  probe.cancel()
  await outcome
  expect(clients[0]!.stop).toHaveBeenCalledOnce()
})

test.each(["exits", "fails to stop"])("closing waits until the probe's process %s", async (end) => {
  const probe = createEngineProbe()
  const run = probe.run({ cwd: "/project" })
  await flush()
  clients[0]!.resolve()
  await run
  let closed = false
  const closing = probe.close().then(() => { closed = true })
  await tick(1_000)
  expect(closed).toBe(false)
  if (end === "exits") exited()
  else failExit(new Error("still running"))
  await closing
  expect(vi.getTimerCount()).toBe(0)
})

test("cleanup returns after two seconds while the probe's process is still exiting", async () => {
  const server = await setupServer()
  clients[0]!.resolve()
  await flush()
  let done = false
  void Promise.resolve(server.cleanup()).then(() => { done = true })
  await tick(1_999)
  expect(done).toBe(false)
  await tick(1)
  expect(done).toBe(true)
  expect(log).toHaveBeenCalledExactlyOnceWith("[opencode-kiro] active engine: v3 (default)")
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
