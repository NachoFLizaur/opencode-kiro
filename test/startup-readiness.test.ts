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
  expect(await send(server, "refused")).toEqual({ error })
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
  expect(String((pending.result as { error: unknown }).error)).toContain("Kiro startup was cancelled")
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
