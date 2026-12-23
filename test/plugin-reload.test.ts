import { createKiroAcp, listModels, type KiroACPProvider } from "kiro-acp-ai-provider"
import { beforeEach, expect, test, vi } from "vitest"
import { flush, providerEditor, setupServer } from "./helpers/server-harness"

vi.mock("kiro-acp-ai-provider", () => ({ createKiroAcp: vi.fn(), listModels: vi.fn() }))

type Server = Awaited<ReturnType<typeof setupServer>>
type Language = {
  doStream(options: object): Promise<{ stream: ReadableStream<string> }>
  doGenerate(options: object): Promise<unknown>
}

let open: { signal: AbortSignal; cancelled: boolean } | undefined
let holding = false
let log: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  open = undefined
  holding = false
  log = vi.spyOn(console, "error").mockImplementation(() => {})
  vi.mocked(listModels).mockReset().mockResolvedValue([{ modelId: "model-a", name: "A", runtimeEfforts: [] }])
  vi.mocked(createKiroAcp).mockReset().mockImplementation(() => {
    const id = vi.mocked(createKiroAcp).mock.calls.length
    return {
      languageModel: () => ({
        async doStream({ abortSignal }: { abortSignal: AbortSignal }) {
          const call = { signal: abortSignal, cancelled: false }
          open = call
          return { stream: new ReadableStream({
            start(controller) {
              controller.enqueue(`provider ${id}`)
              if (!holding) controller.close()
            },
            cancel() { call.cancelled = true },
          }) }
        },
        doGenerate: ({ abortSignal }: { abortSignal: AbortSignal }) => new Promise((_resolve, reject) => {
          open = { signal: abortSignal, cancelled: false }
          abortSignal.addEventListener("abort", () => reject(abortSignal.reason))
        }),
      }),
      shutdown: vi.fn(async () => {}),
    } as unknown as KiroACPProvider
  })
})

function settingsOf(server: Server) {
  const catalog = providerEditor()
  server.transform(catalog.editor)
  return catalog.records.get("kiro")!.provider.settings!
}

/** Like the host: resolved models outlive a plugin, keyed by their settings, and a hit runs no hooks. */
function createHostCache() {
  const languages = new Map<string, Language>()
  return async (server: Server) => {
    const settings = settingsOf(server)
    const key = JSON.stringify(settings)
    const language = languages.get(key) ??
      await server.language(await server.sdk(settings), undefined, settings) as Language
    languages.set(key, language)
    return language
  }
}

test("messages after a plugin reload reach the new instance instead of the disposed one", async () => {
  const resolve = createHostCache()
  const first = await setupServer()
  const read = async (server: Server) => (await (await resolve(server)).doStream({})).stream.getReader().read()
  expect(await read(first)).toEqual({ done: false, value: "provider 1" })
  await first.cleanup()
  const second = await setupServer()
  expect(await read(second)).toEqual({ done: false, value: "provider 2" })
  expect(await read(second)).toEqual({ done: false, value: "provider 2" })
  expect(createKiroAcp).toHaveBeenCalledTimes(2)
})

test("the settings identify one setup: stable across provider reloads, unknown to the SDK and the log", async () => {
  const server = await setupServer({ discover: false })
  const before = settingsOf(server)
  server.credentialChanged()
  await flush()
  expect(server.reload).toHaveBeenCalled()
  expect(settingsOf(server)).toEqual(before)
  const { instance, ...rest } = before
  expect(instance).toEqual(expect.any(String))
  expect(settingsOf(await setupServer({ discover: false }))).toEqual({ ...rest, instance: expect.not.stringMatching(String(instance)) })

  const sdk = await server.sdk(before)
  expect(await server.sdk({ ...before, instance: "other" })).toBe(sdk)
  expect(createKiroAcp).toHaveBeenCalledExactlyOnceWith(expect.not.objectContaining({ instance: expect.anything() }))
  expect(JSON.stringify(log.mock.calls)).not.toContain(instance)
})

test("cleanup cancels an answer that is still streaming", async () => {
  holding = true
  const server = await setupServer()
  const reader = (await (await createHostCache()(server)).doStream({})).stream.getReader()
  expect(await reader.read()).toEqual({ done: false, value: "provider 1" })
  const pending = expect(reader.read()).rejects.toMatchObject({ name: "AbortError", message: "Kiro startup was cancelled" })
  await flush()
  await server.cleanup()
  await pending
  expect(open!.signal.aborted).toBe(true)
  expect(open!.cancelled).toBe(true)
})

test("cleanup cancels a generation that is still running", async () => {
  const server = await setupServer()
  const pending = expect((await createHostCache()(server)).doGenerate({})).rejects.toMatchObject({ name: "AbortError" })
  await flush()
  expect(open).toBeDefined()
  await server.cleanup()
  await pending
})
