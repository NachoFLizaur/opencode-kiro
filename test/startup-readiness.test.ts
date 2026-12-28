import { createKiroAcp, listModels, type KiroACPProvider, type ModelWithEfforts } from "kiro-acp-ai-provider"
import { beforeEach, expect, test, vi } from "vitest"
import { flush, providerEditor, setupServer } from "./helpers/server-harness"

vi.mock("kiro-acp-ai-provider", () => ({
  ACPClient: class {
    async start() {}
    async stop() {}
    getEngineStatus() { return { engine: "v3", selection: "default", ready: true } }
  },
  createKiroAcp: vi.fn(), listModels: vi.fn(),
}))

const inventory: ModelWithEfforts[] = [{ modelId: "claude-haiku-5.5", name: "Haiku", runtimeEfforts: [] }]
const calls: string[] = []
let probes: Array<{ resolve(models: ModelWithEfforts[]): void; reject(error: unknown): void }> = []
beforeEach(() => {
  calls.length = 0
  probes = []
  vi.spyOn(console, "error").mockImplementation(() => {})
  vi.mocked(listModels).mockReset().mockImplementation(() => new Promise((resolve, reject) => { probes.push({ resolve, reject }) }))
  vi.mocked(createKiroAcp).mockReset().mockImplementation(() => ({
    languageModel() {
      return { async doStream(options: { prompt: string }) {
        calls.push(options.prompt)
        return { stream: new ReadableStream({ start(controller) { controller.enqueue("sent"); controller.close() } }) }
      } }
    },
    shutdown: vi.fn(async () => {}),
  }) as unknown as KiroACPProvider)
})

type Outcome = { ok: string | undefined } | { error: unknown }
async function send(server: Awaited<ReturnType<typeof setupServer>>, prompt: string): Promise<Outcome> {
  const catalog = providerEditor()
  server.transform(catalog.editor)
  const sdk = await server.sdk(catalog.records.get("kiro")!.provider.settings!)
  const language = await server.language(sdk, 1_000_000, {}, "claude-haiku-5.5") as {
    doStream(options: { prompt: string }): Promise<{ stream: ReadableStream<string> }>
  }
  const reader = (await language.doStream({ prompt })).stream.getReader()
  try { return { ok: (await reader.read()).value } }
  catch (error) { return { error } }
  finally { await reader.cancel().catch(() => {}) }
}

function track(server: Awaited<ReturnType<typeof setupServer>>, prompt: string) {
  const state = { result: undefined as Outcome | undefined, promise: undefined as unknown as Promise<Outcome> }
  state.promise = send(server, prompt).then((result) => { state.result = result; return result })
  return state
}

test("a temporary rediscovery failure keeps the last good account inventory ready", async () => {
  const server = await setupServer()
  probes[0].resolve(inventory)
  await flush()
  expect(await send(server, "first")).toEqual({ ok: "sent" })
  server.credentialChanged()
  await flush()
  probes[1].reject(new Error("ECONNRESET talking to Kiro"))
  await flush()
  expect(await send(server, "next")).toEqual({ ok: "sent" })
  expect(calls).toEqual(["first", "next"])
  expect(createKiroAcp).toHaveBeenCalledOnce()
})

test("requests remain ready while same-account rediscovery is pending", async () => {
  const server = await setupServer()
  probes[0].resolve(inventory)
  await flush()
  server.credentialChanged()
  await flush()
  const pending = track(server, "during refresh")
  await flush()
  expect(pending.result).toEqual({ ok: "sent" })
})

test("a same-account Kiro credential refresh preserves the queued request", async () => {
  const connection = { type: "credential", id: "account", label: "Before", method: "oauth" }
  const server = await setupServer({}, "/project", undefined, connection)
  const pending = track(server, "queued")
  await flush()
  server.raw.integration.connection.active.mockResolvedValue({ ...connection, label: "Renamed" })
  server.credentialChanged()
  await flush()
  expect(pending.result).toBeUndefined()
  expect(listModels).toHaveBeenCalledOnce()
  probes[0].resolve(inventory)
  expect(await pending.promise).toEqual({ ok: "sent" })
  expect(calls).toEqual(["queued"])
})

test.each(["github", "anthropic"])("another integration's credential update cannot cancel a queued request: %s", async (integrationID) => {
  const server = await setupServer()
  const pending = track(server, "queued")
  await flush()
  const reads = server.raw.integration.connection.active.mock.calls.length
  server.credentialChanged(integrationID)
  await flush()
  expect(pending.result).toBeUndefined()
  expect(server.raw.integration.connection.active).toHaveBeenCalledTimes(reads)
  probes[0].resolve(inventory)
  expect(await pending.promise).toEqual({ ok: "sent" })
})

test("exhausted initial transient retries release future requests for SDK validation", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
  const server = await setupServer()
  for (const [index, pause] of [5_000, 20_000, 60_000, undefined].entries()) {
    expect(probes).toHaveLength(index + 1)
    probes[index].reject(new Error(`transient ${index}`))
    await flush()
    if (pause !== undefined) await vi.advanceTimersByTimeAsync(pause)
  }
  expect(await send(server, "later")).toEqual({ ok: "sent" })
  expect(listModels).toHaveBeenCalledTimes(4)
  expect(vi.getTimerCount()).toBe(0)
})

test("a request arriving during the deadline retry pause waits for the next attempt", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
  const server = await setupServer()
  await vi.advanceTimersByTimeAsync(60_001)
  const pending = track(server, "fresh during pause")
  await flush()
  expect(pending.result).toBeUndefined()
  expect(calls).toEqual([])
  await vi.advanceTimersByTimeAsync(4_999)
  expect(probes).toHaveLength(2)
  probes[1].resolve(inventory)
  expect(await pending.promise).toEqual({ ok: "sent" })
  expect(calls).toEqual(["fresh during pause"])
})

test("a duplicate initial inventory permits SDK validation without publishing the invalid list", async () => {
  const server = await setupServer()
  probes[0].resolve([...inventory, ...inventory])
  await flush()
  expect(await send(server, "fallback")).toEqual({ ok: "sent" })
  expect(server.reload).not.toHaveBeenCalled()
})

test("a duplicate rediscovery preserves readiness with the previous inventory", async () => {
  const server = await setupServer()
  probes[0].resolve(inventory)
  await flush()
  server.credentialChanged()
  await flush()
  probes[1].resolve([...inventory, ...inventory])
  await flush()
  expect(await send(server, "retained")).toEqual({ ok: "sent" })
})

test("an authoritative empty inventory remains authoritative after a transient refresh error", async () => {
  const server = await setupServer()
  probes[0].resolve([])
  await flush()
  server.credentialChanged()
  await flush()
  probes[1].reject(new Error("temporary discovery failure"))
  await flush()
  const result = await send(server, "unavailable")
  expect(result).toHaveProperty("error")
  expect(String((result as { error: unknown }).error)).toContain('Kiro model "claude-haiku-5.5" is not available')
  expect(calls).toEqual([])
})

test.each(["Not logged in", "No supported Kiro engine: unavailable"])("a final rediscovery cause remains terminal even with an inventory: %s", async (message) => {
  const server = await setupServer()
  probes[0].resolve(inventory)
  await flush()
  server.credentialChanged()
  await flush()
  const error = new Error(message)
  probes[1].reject(error)
  await flush()
  const refused = track(server, "refused")
  await flush()
  expect(refused.result).toBeUndefined()
  probes[2].reject(error)
  expect(await refused.promise).toEqual({ error })
  expect(calls).toEqual([])
})

test("invalidation waits for the active-connection check to confirm logout", async () => {
  const server = await setupServer()
  const pending = track(server, "queued")
  await flush()
  let checked!: (value: unknown) => void
  server.raw.integration.connection.active.mockReturnValue(new Promise((resolve) => { checked = resolve }))
  server.credentialChanged()
  await flush()
  expect(pending.result).toBeUndefined()
  checked(undefined)
  await pending.promise
  expect(String((pending.result as { error: unknown }).error)).toContain("Not logged in")
  expect(calls).toEqual([])
})

const account = (id: string) => ({ type: "credential", id, label: id, method: "oauth" })

test("an account switch reloads the models before the new account's list arrives", async () => {
  const server = await setupServer({}, "/project", undefined, account("old"))
  probes[0].resolve([{ modelId: "old-account-model", name: "Old", runtimeEfforts: [] }])
  await flush()
  expect(server.reload).toHaveBeenCalledTimes(1)
  let published: string[] = []
  server.reload.mockImplementation(async () => {
    const catalog = providerEditor()
    server.transform(catalog.editor)
    published = [...catalog.records.get("kiro")!.models.keys()]
  })
  server.raw.integration.connection.active.mockResolvedValue(account("new"))
  server.credentialChanged()
  await flush()
  expect(probes).toHaveLength(2)
  expect(server.reload).toHaveBeenCalledTimes(2)
  expect(published).not.toContain("old-account-model")
  expect(published).toContain("claude-haiku-5.5")
})

test("a failing reload after an account switch does not stop the new discovery", async () => {
  const server = await setupServer({}, "/project", undefined, account("old"))
  probes[0].resolve(inventory)
  await flush()
  server.reload.mockRejectedValueOnce(new Error("reload failed"))
  server.raw.integration.connection.active.mockResolvedValue(account("new"))
  server.credentialChanged()
  await flush()
  expect(probes).toHaveLength(2)
  const pending = track(server, "new account")
  await flush()
  probes[1].resolve(inventory)
  expect(await pending.promise).toEqual({ ok: "sent" })
})

function heldReads(server: Awaited<ReturnType<typeof setupServer>>) {
  const reads: Array<{ resolve(value: unknown): void; reject(error: unknown): void }> = []
  server.raw.integration.connection.active.mockImplementation(() =>
    new Promise((resolve, reject) => { reads.push({ resolve, reject }) }))
  return reads
}

test("an older connection read cannot undo a newer one", async () => {
  const server = await setupServer({}, "/project", undefined, account("current"))
  const pending = track(server, "queued")
  await flush()
  const reads = heldReads(server)
  server.credentialChanged()
  await flush()
  server.credentialChanged()
  await flush()
  expect(reads).toHaveLength(2)
  reads[1].resolve(account("current"))
  await flush()
  reads[0].resolve(undefined)
  await flush()
  expect(pending.result).toBeUndefined()
  server.raw.integration.connection.active.mockResolvedValue(account("current"))
  probes[0].resolve(inventory)
  expect(await pending.promise).toEqual({ ok: "sent" })
  expect(listModels).toHaveBeenCalledOnce()
})

test("a login during setup is not overwritten by setup's older read", async () => {
  let reads = 0
  const server = await setupServer({}, "/project", undefined, async (credentialChanged: () => void) => {
    if (++reads > 1) return account("current")
    credentialChanged()
    await flush()
    return undefined
  })
  await flush()
  await flush()
  const pending = track(server, "after login")
  await flush()
  expect(pending.result).toBeUndefined()
  probes[0].resolve(inventory)
  expect(await pending.promise).toEqual({ ok: "sent" })
})

test("a failed connection read during setup fails messages instead of leaving them waiting", async () => {
  const server = await setupServer({}, "/project", undefined, async () => { throw new Error("database is locked") })
  const result = await send(server, "unreadable")
  expect(String((result as { error: unknown }).error)).toContain("Kiro startup check failed; this message was not sent: database is locked")
  expect(calls).toEqual([])
})

test("a logout found by a scheduled attempt fails later messages at once", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
  const server = await setupServer({}, "/project", undefined, account("current"))
  const pending = track(server, "queued")
  await flush()
  probes[0].reject(new Error("temporary discovery failure"))
  await flush()
  server.raw.integration.connection.active.mockResolvedValue(undefined)
  await vi.advanceTimersByTimeAsync(5_000)
  await flush()
  expect(String((pending.result as { error: unknown }).error)).toContain("Not logged in")
  expect(probes).toHaveLength(1)
  expect(calls).toEqual([])
})

test("a connection read that outlives disposal starts no discovery", async () => {
  const server = await setupServer({}, "/project", undefined, account("current"))
  probes[0].resolve(inventory)
  await flush()
  const reads = heldReads(server)
  server.credentialChanged()
  await flush()
  await server.cleanup()
  reads[0].resolve(account("current"))
  await flush()
  expect(probes).toHaveLength(1)
})

const errorText = (result: Outcome | undefined) => String((result as { error?: unknown } | undefined)?.error)
const CHANGED = "The Kiro connection selected in OpenCode changed during startup; send this message again."

test.each(["with", "without"])("an account switch during the reload does not release old messages (%s a credential event)", async (event) => {
  const server = await setupServer({}, "/project", undefined, account("old"))
  const pending = track(server, "old account")
  await flush()
  server.reload.mockImplementationOnce(async () => {
    server.raw.integration.connection.active.mockResolvedValue(account("new"))
    if (event === "with") server.credentialChanged()
    await flush()
  })
  probes[0].resolve(inventory)
  await flush()
  await flush()
  expect(errorText(pending.result)).toContain(CHANGED)
  expect(calls).toEqual([])
  const next = track(server, "new account")
  await flush()
  probes[1].resolve(inventory)
  expect(await next.promise).toEqual({ ok: "sent" })
  expect(calls).toEqual(["new account"])
})

test("an account switch after a duplicate list refuses the waiting message", async () => {
  const server = await setupServer({}, "/project", undefined, account("old"))
  const pending = track(server, "old account")
  await flush()
  server.raw.integration.connection.active.mockResolvedValueOnce(account("old")).mockResolvedValue(account("new"))
  probes[0].resolve([...inventory, ...inventory])
  await flush()
  expect(errorText(pending.result)).toContain(CHANGED)
  expect(calls).toEqual([])
})

test("an account switch during the last discovery attempt refuses the waiting message", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
  const server = await setupServer({}, "/project", undefined, account("old"))
  for (const [index, pause] of [5_000, 20_000, 60_000].entries()) {
    probes[index].reject(new Error(`transient ${index}`))
    await flush()
    await vi.advanceTimersByTimeAsync(pause)
  }
  const pending = track(server, "old account")
  await flush()
  server.raw.integration.connection.active.mockResolvedValue(account("new"))
  probes[3].reject(new Error("transient 3"))
  await flush()
  expect(errorText(pending.result)).toContain(CHANGED)
  expect(calls).toEqual([])
})

test("a logout without a credential event refuses the waiting message with the login cause", async () => {
  const server = await setupServer({}, "/project", undefined, account("old"))
  const pending = track(server, "old account")
  await flush()
  server.raw.integration.connection.active.mockResolvedValueOnce(account("old")).mockResolvedValue(undefined)
  probes[0].resolve(inventory)
  await flush()
  expect(errorText(pending.result)).toContain("Not logged in")
  expect(calls).toEqual([])
})

test("a message that never waited gets only the check right before it is sent", async () => {
  const server = await setupServer({}, "/project", undefined, account("old"))
  probes[0].resolve(inventory)
  await flush()
  const reads = server.raw.integration.connection.active.mock.calls.length
  server.raw.integration.connection.active.mockResolvedValue(account("new"))
  expect(await send(server, "direct")).toEqual({ ok: "sent" })
  expect(server.raw.integration.connection.active).toHaveBeenCalledTimes(reads + 1)
})

test("a connection without an identity is not compared", async () => {
  const server = await setupServer({}, "/project", undefined, { integrationID: "kiro", label: "before" })
  const pending = track(server, "queued")
  await flush()
  server.raw.integration.connection.active.mockResolvedValue({ integrationID: "kiro", label: "after" })
  probes[0].resolve(inventory)
  expect(await pending.promise).toEqual({ ok: "sent" })
})

test("messages keep their order while the account is checked", async () => {
  const server = await setupServer({}, "/project", undefined, account("current"))
  const first = track(server, "first")
  await flush()
  const second = track(server, "second")
  await flush()
  const reads = heldReads(server)
  probes[0].resolve(inventory)
  await flush()
  reads[0].resolve(account("current"))
  await flush()
  expect(reads).toHaveLength(2)
  const third = track(server, "third")
  await flush()
  expect(calls).toEqual([])
  reads[1].resolve(account("current"))
  await flush()
  expect(reads, "one more for each message right before it is sent").toHaveLength(5)
  for (const read of reads.slice(2)) read.resolve(account("current"))
  await Promise.all([first.promise, second.promise, third.promise])
  expect(calls).toEqual(["first", "second", "third"])
})

test("a failed account check refuses the waiting messages", async () => {
  const server = await setupServer({}, "/project", undefined, account("current"))
  const pending = track(server, "queued")
  await flush()
  server.raw.integration.connection.active.mockResolvedValueOnce(account("current"))
    .mockRejectedValueOnce(new Error("database is locked"))
  probes[0].resolve(inventory)
  await flush()
  expect(errorText(pending.result)).toContain("Kiro startup check failed; this message was not sent: database is locked")
  expect(calls).toEqual([])
})

test("a connection change found just before publishing drops the old models once", async () => {
  const server = await setupServer({}, "/project", undefined, account("old"))
  probes[0].resolve([{ modelId: "old-account-model", name: "Old", runtimeEfforts: [] }])
  await flush()
  server.credentialChanged()
  await flush()
  server.raw.integration.connection.active.mockResolvedValue(account("new"))
  probes[1].resolve(inventory)
  await flush()
  const catalog = providerEditor()
  server.transform(catalog.editor)
  expect([...catalog.records.get("kiro")!.models.keys()]).not.toContain("old-account-model")
  expect(server.reload).toHaveBeenCalledTimes(2)
  expect(probes).toHaveLength(2)
})
