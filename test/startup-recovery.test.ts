import { createKiroAcp, listModels, type KiroACPProvider, type ModelWithEfforts } from "kiro-acp-ai-provider"
import { beforeEach, expect, test, vi } from "vitest"
import { createRetryGuard, type RetryInput } from "../src/server/retry"
import { createStartupQueue } from "../src/server/startup"
import { flush, providerEditor, setupServer } from "./helpers/server-harness"

vi.mock("kiro-acp-ai-provider", () => ({
  ACPClient: class {
    async start() {}
    async stop() {}
    getEngineStatus() { return { engine: "v3", selection: "default", ready: true } }
  },
  createKiroAcp: vi.fn(), listModels: vi.fn(),
}))

const MISSING_CLI = "No kiro-cli executable on an absolute PATH entry outside the current directory"
const ownEnv = { env: { PATH: "/opt/kiro/bin" } }
const inventory: ModelWithEfforts[] = [{ modelId: "claude-haiku-5.5", name: "Haiku", runtimeEfforts: [] }]
const calls: string[] = []
let probes: Array<{ resolve(models: ModelWithEfforts[]): void; reject(error: unknown): void }> = []

beforeEach(() => {
  calls.length = 0
  probes = []
  vi.spyOn(console, "error").mockImplementation(() => {})
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
  vi.mocked(listModels).mockReset().mockImplementation(() => new Promise((resolve, reject) => { probes.push({ resolve, reject }) }))
  vi.mocked(createKiroAcp).mockReset().mockImplementation(() => ({
    languageModel() {
      return { async doStream(options: { prompt: string }) {
        calls.push(options.prompt)
        return { stream: new ReadableStream({ start(controller) { controller.enqueue("answered"); controller.close() } }) }
      } }
    },
    shutdown: vi.fn(async () => {}),
  }) as unknown as KiroACPProvider)
})

type Server = Awaited<ReturnType<typeof setupServer>>

async function send(server: Server, prompt: string, options: { env?: Record<string, string>; signal?: AbortSignal } = {}) {
  const catalog = providerEditor()
  server.transform(catalog.editor)
  const settings = { ...catalog.records.get("kiro")!.provider.settings!, ...(options.env ? { env: options.env } : {}) }
  const language = await server.language(await server.sdk(settings), 1_000_000, settings, "claude-haiku-5.5") as {
    doStream(options: { prompt: string; abortSignal?: AbortSignal }): Promise<{ stream: ReadableStream<string> }>
  }
  const reader = (await language.doStream({ prompt, abortSignal: options.signal })).stream.getReader()
  try { return (await reader.read()).value }
  catch (error) { return error }
  finally { await reader.cancel().catch(() => {}) }
}

test("a missing kiro-cli fails waiting messages at once and schedules no further attempt", async () => {
  const server = await setupServer()
  const waiting = send(server, "waiting")
  await flush()
  const cause = new Error(MISSING_CLI)
  probes[0].reject(cause)
  expect(await waiting).toBe(cause)
  expect(performance.now()).toBe(0)
  await vi.advanceTimersByTimeAsync(300_000)
  expect(probes).toHaveLength(1)
  expect(calls).toEqual([])
})

test("a missing kiro-cli still sends messages whose provider has its own environment", async () => {
  const server = await setupServer()
  const plain = send(server, "plain")
  await flush()
  const waiting = send(server, "own environment", { env: { PATH: "/opt/kiro/bin" } })
  await flush()
  const cause = new Error(MISSING_CLI)
  probes[0].reject(cause)
  expect(await plain).toBe(cause)
  expect(await waiting).toBe("answered")
  expect(await send(server, "later", { env: { PATH: "/opt/kiro/bin" } })).toBe("answered")
  expect(calls).toEqual(["own environment", "later"])
  expect(probes).toHaveLength(1)
})

const account = (id: string) => ({ type: "credential", id, label: id, method: "oauth" })
const LOGGED_OUT = new Error("error: Not logged in")

async function failedStart(connection: unknown = account("current")) {
  const server = await setupServer({}, "/project", undefined, connection)
  probes[0].reject(LOGGED_OUT)
  await flush()
  return server
}

test("after a login in a terminal the next message is answered once", async () => {
  const server = await setupServer()
  const early = send(server, "early")
  await flush()
  probes[0].reject(LOGGED_OUT)
  expect(await early).toBe(LOGGED_OUT)
  const next = send(server, "after login")
  await flush()
  expect(probes).toHaveLength(2)
  expect(calls).toEqual([])
  probes[1].resolve(inventory)
  expect(await next).toBe("answered")
  expect(calls).toEqual(["after login"])
})

test("a message sent in reaction to the failure starts its own discovery", async () => {
  const server = await setupServer()
  const language = await server.language(await server.sdk({ cwd: "/project" }), 1_000_000, {}, "claude-haiku-5.5") as {
    doStream(options: { prompt: string }): Promise<{ stream: ReadableStream<string> }>
  }
  const early = (await language.doStream({ prompt: "early" })).stream.getReader()
  const next = (await language.doStream({ prompt: "reaction" })).stream.getReader()
  const reaction = early.read().catch(() => next.read())
  await flush()
  probes[0].reject(LOGGED_OUT)
  await flush()
  expect(probes).toHaveLength(2)
  probes[1].resolve(inventory)
  expect(await reaction).toEqual({ value: "answered", done: false })
})

test("a login after a logout during discovery does not wait for the abandoned attempt", async () => {
  const server = await setupServer({}, "/project", undefined, account("current"))
  server.raw.integration.connection.active.mockResolvedValue(undefined)
  server.credentialChanged()
  await flush()
  server.raw.integration.connection.active.mockResolvedValue(account("current"))
  const next = send(server, "after login")
  await flush()
  expect(probes).toHaveLength(2)
  probes[1].resolve(inventory)
  expect(await next).toBe("answered")
})

test("recovery with an earlier model list still waits for the new answer", async () => {
  const server = await setupServer()
  probes[0].resolve(inventory)
  await flush()
  server.credentialChanged()
  await flush()
  probes[1].reject(LOGGED_OUT)
  await flush()
  const next = send(server, "next")
  await flush()
  expect(probes).toHaveLength(3)
  expect(calls).toEqual([])
  const cause = new Error("Not logged in")
  probes[2].reject(cause)
  expect(await next).toBe(cause)
  expect(calls).toEqual([])
})

test("concurrent new messages share one discovery while the connection read is slow", async () => {
  const server = await failedStart()
  let answer!: (value: unknown) => void
  server.raw.integration.connection.active.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
  const reads = server.raw.integration.connection.active.mock.calls.length
  const first = send(server, "first")
  await flush()
  const second = send(server, "second")
  await flush()
  expect(server.raw.integration.connection.active).toHaveBeenCalledTimes(reads + 1)
  answer(account("current"))
  await flush()
  expect(probes).toHaveLength(2)
  probes[1].resolve(inventory)
  expect(await Promise.all([first, second])).toEqual(["answered", "answered"])
  expect(calls).toEqual(["first", "second"])
})

test("a failed recovery fails its messages and does not restart on its own", async () => {
  const server = await failedStart()
  const first = send(server, "first")
  await flush()
  const second = send(server, "second")
  await flush()
  const cause = new Error("No supported Kiro engine: unavailable")
  probes[1].reject(cause)
  expect(await Promise.all([first, second])).toEqual([cause, cause])
  await vi.advanceTimersByTimeAsync(600_000)
  expect(probes).toHaveLength(2)
  expect(calls).toEqual([])
  expect(vi.getTimerCount()).toBe(0)
})

test("messages that expired or were aborted during recovery are never sent by a late success", async () => {
  const server = await failedStart()
  const expired = send(server, "expired")
  await flush()
  const abort = new AbortController()
  const aborted = send(server, "aborted", { signal: abort.signal })
  await vi.advanceTimersByTimeAsync(1_000)
  const reason = new Error("stopped by the user")
  abort.abort(reason)
  expect(await aborted).toBe(reason)
  await vi.advanceTimersByTimeAsync(59_000)
  expect(String(await expired)).toContain("Kiro did not become ready within 60 seconds")
  probes[1].resolve(inventory)
  await flush()
  expect(calls).toEqual([])
})

test("an already aborted message starts no discovery", async () => {
  const server = await failedStart()
  expect(await send(server, "aborted", { signal: AbortSignal.abort(LOGGED_OUT) })).toBe(LOGGED_OUT)
  await flush()
  expect(probes).toHaveLength(1)
})

test("the message that finds an account switch survives it", async () => {
  const server = await failedStart(account("old"))
  server.raw.integration.connection.active.mockResolvedValue(account("new"))
  const next = send(server, "on the new account")
  await flush()
  expect(probes).toHaveLength(2)
  probes[1].resolve(inventory)
  expect(await next).toBe("answered")
  expect(calls).toEqual(["on the new account"])
})

test("a message that joins a recovery is bound to the account it finds", async () => {
  const server = await failedStart(account("old"))
  let found!: (value: unknown) => void
  server.raw.integration.connection.active.mockReturnValueOnce(new Promise((resolve) => { found = resolve }))
    .mockResolvedValue(account("new"))
  const first = send(server, "first")
  await flush()
  const joined = send(server, "joined")
  await flush()
  found(account("new"))
  await flush()
  probes[1].resolve(inventory)
  expect(await Promise.all([first, joined])).toEqual(["answered", "answered"])
  expect(calls).toEqual(["first", "joined"])
})

test("a failed connection read during recovery is refused without a host retry", async () => {
  const server = await failedStart()
  server.raw.integration.connection.active.mockRejectedValueOnce(new Error("database is locked"))
  const error = await send(server, "unreadable") as Error
  expect(error.message).toBe("Kiro startup check failed; this message was not sent: database is locked")
  const input: RetryInput = { error: { type: "unknown", message: error.message }, decision: { retry: true, delay: 100 } }
  await createRetryGuard({ loadMatcher: async () => () => false }).decide(input)
  expect(input.decision).toEqual({ retry: false })
  expect(probes).toHaveLength(1)
})

test("a failed start stays idle until a message or credential change arrives", async () => {
  const server = await failedStart()
  const reads = server.raw.integration.connection.active.mock.calls.length
  await vi.advanceTimersByTimeAsync(600_000)
  expect(probes).toHaveLength(1)
  expect(server.raw.integration.connection.active).toHaveBeenCalledTimes(reads)
  expect(vi.getTimerCount()).toBe(0)
})

test("the missing-CLI text inside another failure does not skip a failed discovery", async () => {
  const server = await setupServer()
  const waiting = send(server, "own environment", ownEnv)
  await flush()
  probes[0].reject(new Error(`Process exited (code=1)\n\nkiro-cli stderr:\n${MISSING_CLI}`))
  await flush()
  expect(calls).toEqual([])
  await vi.advanceTimersByTimeAsync(5_000)
  expect(probes).toHaveLength(2)
  probes[1].resolve(inventory)
  expect(await waiting).toBe("answered")
})

const CHANGED = "The Kiro connection selected in OpenCode changed during startup; send this message again."

/** One message of account "old" with its own environment, held in its account check. */
async function heldCheck() {
  const server = await setupServer({}, "/project", undefined, account("old"))
  const old = send(server, "old account", ownEnv)
  await flush()
  let answer!: (value: unknown) => void
  server.raw.integration.connection.active.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
  probes[0].reject(new Error(MISSING_CLI))
  await flush()
  return { server, old, answer }
}

test.each(["old", "new"])("a waiting message is not sent on the account another message's discovery found (check answers %s)", async (seen) => {
  const { server, old, answer } = await heldCheck()
  server.raw.integration.connection.active.mockResolvedValue(account("new"))
  const next = send(server, "new account")
  await flush()
  expect(probes).toHaveLength(2)
  answer(account(seen))
  await flush()
  probes[1].resolve(inventory)
  expect(await next).toBe("answered")
  expect(String(await old)).toContain(CHANGED)
  expect(calls).toEqual(["new account"])
})

test("a refused account check leaves the message that is starting a new discovery alone", async () => {
  const { server, old, answer } = await heldCheck()
  let found!: (value: unknown) => void
  server.raw.integration.connection.active.mockReturnValueOnce(new Promise((resolve) => { found = resolve }))
    .mockResolvedValue(account("new"))
  const next = send(server, "new account")
  await flush()
  answer(account("new"))
  expect(String(await old)).toContain(CHANGED)
  found(account("new"))
  await flush()
  probes[1].resolve(inventory)
  expect(await next).toBe("answered")
  expect(calls).toEqual(["new account"])
})

test("a waiting message is still sent when another message's discovery confirms its account", async () => {
  const { server, old, answer } = await heldCheck()
  const next = send(server, "next")
  await flush()
  answer(account("old"))
  await flush()
  expect(calls).toEqual([])
  probes[1].resolve(inventory)
  expect(await Promise.all([old, next])).toEqual(["answered", "answered"])
  expect(calls).toEqual(["old account", "next"])
})

test("messages bound to two accounts are released together only for the confirmed one", async () => {
  const sent: string[] = []
  const checks: Array<{ key: unknown; pass(): void }> = []
  const queue = createStartupQueue(undefined, undefined, () => ({
    recover: async () => {},
    verifyAccount: (key) => new Promise<void>((pass) => { checks.push({ key, pass }) }),
  }))
  const model = { doGenerate: async ({ prompt }: { prompt: string }) => { sent.push(prompt); return prompt } }
  const queued = (prompt: string, own = false) => queue.wrap(model, "model-a", own).doGenerate({ prompt }).catch((error: Error) => error.message)
  queue.update({ kind: "account", key: "a" })
  const first = queued("bound to a", true)
  queue.update({ kind: "failed", error: new Error(MISSING_CLI), missingCli: true })
  const second = queued("bound to b")
  queue.update({ kind: "account", key: "b" })
  queue.update({ kind: "ready", models: [{ modelId: "model-a" }] })
  await flush()
  expect(checks.map(({ key }) => key)).toEqual(["a", "b"])
  for (const { pass } of checks) pass()
  expect(await Promise.all([first, second])).toEqual([CHANGED, "bound to b"])
  expect(sent).toEqual(["bound to b"])
  queue.dispose()
})

/** Account "old" has a list, and its last refresh ended in a final failure. */
async function failedRefresh() {
  const server = await setupServer({}, "/project", undefined, account("old"))
  probes[0].resolve(inventory)
  await flush()
  server.credentialChanged()
  await flush()
  probes[1].reject(LOGGED_OUT)
  await flush()
  return server
}

test("a message that recovers with a kept model list is bound to the account confirmed first", async () => {
  const server = await failedRefresh()
  const old = send(server, "old account")
  await flush()
  expect(probes).toHaveLength(3)
  server.raw.integration.connection.active.mockResolvedValue(account("new"))
  server.credentialChanged()
  await flush()
  expect(probes).toHaveLength(4)
  probes[3].resolve(inventory)
  expect(String(await old)).toContain(CHANGED)
  expect(calls).toEqual([])
})

test("an older attempt's list does not release a message whose account is not confirmed yet", async () => {
  const server = await setupServer({}, "/project", undefined, account("old"))
  const early = send(server, "early")
  await flush()
  probes[0].reject(new Error("temporary discovery failure"))
  await flush()
  await vi.advanceTimersByTimeAsync(5_000)
  expect(probes).toHaveLength(2)
  const { active } = server.raw.integration.connection
  active.mockRejectedValueOnce(new Error("database is locked"))
  await vi.advanceTimersByTimeAsync(55_000)
  expect(String(await early)).toContain("database is locked")

  let confirm!: (value: unknown) => void
  active.mockReturnValueOnce(new Promise((resolve) => { confirm = resolve }))
  const next = send(server, "next")
  await flush()
  probes[1].resolve(inventory)
  await flush()
  expect(calls).toEqual([])
  active.mockResolvedValue(account("new"))
  confirm(account("new"))
  await flush()
  expect(probes).toHaveLength(3)
  probes[2].resolve(inventory)
  expect(await next).toBe("answered")
})

test("a stuck account check fails only its own message and its late answer is ignored", async () => {
  const server = await setupServer({}, "/project", undefined, account("current"))
  const first = send(server, "first")
  await flush()
  await vi.advanceTimersByTimeAsync(30_000)
  let late!: (value: unknown) => void
  server.raw.integration.connection.active.mockResolvedValueOnce(account("current"))
    .mockReturnValueOnce(new Promise((resolve) => { late = resolve }))
  probes[0].resolve(inventory)
  await flush()
  const second = send(server, "second")
  await flush()
  expect(calls).toEqual([])
  await vi.advanceTimersByTimeAsync(30_000)
  expect(String(await first)).toContain("Kiro did not become ready within 60 seconds")
  await flush()
  expect(calls).toEqual(["second"])
  expect(await second).toBe("answered")
  late(undefined)
  await flush()
  expect(await send(server, "third")).toBe("answered")
  expect(calls).toEqual(["second", "third"])
  expect(probes).toHaveLength(1)
})

/** The first attempt failed for a moment and the second one is still running after 60 seconds. */
async function slowRetry(options: { signal?: AbortSignal } = {}) {
  const server = await setupServer({}, "/project", undefined, account("current"))
  const first = send(server, "first", options)
  await flush()
  probes[0].reject(new Error("temporary discovery failure"))
  await flush()
  await vi.advanceTimersByTimeAsync(5_000)
  expect(probes).toHaveLength(2)
  return { server, first, active: server.raw.integration.connection.active }
}

test("an aborted message leaves no stuck account check behind", async () => {
  const abort = new AbortController()
  const { server, first, active } = await slowRetry({ signal: abort.signal })
  active.mockReturnValueOnce(new Promise(() => {}))
  await vi.advanceTimersByTimeAsync(55_000)
  abort.abort(LOGGED_OUT)
  expect(await first).toBe(LOGGED_OUT)
  const next = send(server, "next")
  await flush()
  probes[1].resolve(inventory)
  await flush()
  expect(calls).toEqual(["next"])
  expect(await next).toBe("answered")
})

test("a newly confirmed account replaces a stuck check for the messages still waiting", async () => {
  const { server, old } = await heldCheck()
  const next = send(server, "next")
  await flush()
  probes[1].resolve(inventory)
  await flush()
  expect(calls).toEqual(["old account", "next"])
  expect(await Promise.all([old, next])).toEqual(["answered", "answered"])
})

test("an unreadable account refuses a recovering message even while an older attempt runs", async () => {
  const { server, first, active } = await slowRetry()
  active.mockRejectedValueOnce(new Error("database is locked")).mockRejectedValueOnce(new Error("still locked"))
  await vi.advanceTimersByTimeAsync(55_000)
  expect(String(await first)).toContain("database is locked")
  expect(String(await send(server, "next"))).toContain("still locked")
  expect(calls).toEqual([])
})

test("a stuck connection read during recovery does not hold the next message", async () => {
  const server = await failedStart()
  server.raw.integration.connection.active.mockReturnValueOnce(new Promise(() => {}))
  const first = send(server, "first")
  await vi.advanceTimersByTimeAsync(60_000)
  expect(String(await first)).toContain("Kiro did not become ready within 60 seconds")
  const next = send(server, "next")
  await flush()
  expect(probes).toHaveLength(2)
  probes[1].resolve(inventory)
  expect(await next).toBe("answered")
})
