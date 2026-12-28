import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createKiroAcp, listModels, verifyAuthAsync, type KiroACPProvider } from "kiro-acp-ai-provider"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { createHandover } from "../src/server/provider-handover"
import { ACCOUNT_CHANGED, STILL_ANSWERING } from "../src/server/startup"
import { flush, providerEditor, setupServer } from "./helpers/server-harness"

vi.mock("kiro-acp-ai-provider", () => ({ createKiroAcp: vi.fn(), listModels: vi.fn(), verifyAuthAsync: vi.fn() }))

const A = "made-up-key-a"
const B = "made-up-key-b"
const BOUND_MS = 15_000

type Server = Awaited<ReturnType<typeof setupServer>>
type Options = { prompt: unknown[]; headers: Record<string, string>; abortSignal?: AbortSignal; tools?: unknown[] }
type Language = { doStream(options: Options): Promise<{ stream: ReadableStream<string> }> }
type Credential = { id: string; access: string }

/** The simulated provider: its account, its open answers and its end. */
interface Kiro {
  account: string
  sent: Options[]
  finish: Array<() => void>
  exit: () => void
  shutdown: ReturnType<typeof vi.fn>
  cancelTool?: (callId: string) => void
  stall?: (event: object) => unknown
}

let data: string
let kiros: Kiro[]
/** Answers stay open until finished by the test. */
let holding: boolean
/** Processes exit only when the test says so. */
let hanging: boolean
let log: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  data = mkdtempSync(join(tmpdir(), "kiro-key-"))
  vi.stubEnv("XDG_DATA_HOME", data)
  // Of two simultaneous imports vitest gives one the real SDK, which must not find a real kiro-cli.
  vi.stubEnv("PATH", data)
  for (const name of ["KIRO_API_KEY", "KIRO_HOME", "KIRO_RUNTIME_DIR"]) vi.stubEnv(name, undefined)
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
  log = vi.spyOn(console, "error").mockImplementation(() => {})
  kiros = []
  holding = hanging = false
  vi.mocked(verifyAuthAsync).mockReset().mockResolvedValue({ installed: true, authenticated: false })
  vi.mocked(listModels).mockReset().mockResolvedValue([{ modelId: "model-a", name: "A", runtimeEfforts: [] }])
  vi.mocked(createKiroAcp).mockReset().mockImplementation((settings) => {
    const account = settings?.env?.KIRO_API_KEY || "login"
    const kiro: Kiro = {
      account, sent: [], finish: [], exit: () => {},
      shutdown: vi.fn(() => new Promise<void>((resolve) => { kiro.exit = resolve; if (!hanging) resolve() })),
    }
    kiros.push(kiro)
    return {
      shutdown: kiro.shutdown,
      onToolCallCancelled: (listener: Kiro["cancelTool"]) => { kiro.cancelTool = listener; return () => { kiro.cancelTool = undefined } },
      onStall: (listener: Kiro["stall"]) => { kiro.stall = listener; return () => { kiro.stall = undefined } },
      languageModel: () => ({
        async doStream(options: Options) {
          kiro.sent.push(options)
          return { stream: new ReadableStream({ start(controller) {
            controller.enqueue(account)
            const finish = () => { controller.enqueue("end"); controller.close() }
            if (holding) kiro.finish.push(finish)
            else finish()
          } }) }
        },
      }),
    } as unknown as KiroACPProvider
  })
})
afterEach(() => {
  // Before the harness cleans up its servers.
  hanging = false
  for (const kiro of kiros) kiro.exit()
  vi.unstubAllEnvs()
  rmSync(data, { recursive: true, force: true, maxRetries: 3 })
})

/** OpenCode with one credential store, any number of locations, and a cache of resolved models that no hook call interrupts. */
async function createHost({ stored = [], directories = ["/project"], options = {}, apiKey }: {
  stored?: Credential[]; directories?: string[]; options?: Record<string, unknown>; apiKey?: string
} = {}) {
  let credentials = [...stored]
  const connection = () => credentials[0]
    ? { type: "credential", id: credentials[0].id, label: "Kiro" }
    : process.env.KIRO_API_KEY ? { type: "env", name: "KIRO_API_KEY" } : undefined
  const access = (item: { type?: string; id?: string }) =>
    item.type === "env" ? process.env.KIRO_API_KEY : credentials.find(({ id }) => id === item.id)?.access
  const open = (directory: string) => setupServer(options, directory, undefined, connection, {
    resolve: async (item) => {
      const key = access(item as object)
      return key === "kiro-cli" || key?.startsWith("old-token") ? { type: "oauth", access: key } : key && { type: "key", key }
    },
    configuredApiKey: apiKey,
  })
  const servers: Server[] = []
  for (const directory of directories) servers.push(await open(directory))
  const cached = new Map<string, Language>()
  let forgets = true

  const settingsOf = (server: Server) => {
    const catalog = providerEditor()
    server.transform(catalog.editor)
    return catalog.records.get("kiro")!.provider.settings!
  }
  async function resolve(server: Server, key = access(connection() ?? {}) ?? apiKey, model = "model-a") {
    const settings: Record<string, unknown> = { ...settingsOf(server), apiKey: key }
    if (!forgets) delete settings.instance
    const id = JSON.stringify([server.directory, settings, model])
    let language = cached.get(id)
    if (!language) cached.set(id, language = await server.language(await server.sdk(settings), undefined, settings, model) as Language)
    return language
  }
  return {
    servers, settingsOf, resolve, open,
    /** Models the host lists for a location. */
    models(server = servers[0]!) {
      const catalog = providerEditor()
      server.transform(catalog.editor)
      return [...catalog.records.get("kiro")!.models.keys()]
    },
    /** A host whose cached models survive the plugin's reload. */
    keepModels() { forgets = false },
    /** Changes the store; hosts announce it to every location, unless the event got lost. */
    async connect(next: Credential[], { announced = true } = {}) {
      credentials = next
      if (!announced) return
      for (const server of servers) server.push({ type: "credential.updated", data: {} })
      for (const server of servers) server.push({ type: "credential.switched", data: { integrationID: "kiro", credentialID: null } })
      await flush()
    },
    send(text: string, { server = servers[0]!, prompt = [{ role: "user", content: text }], signal, session = "ses_a", key, model }: {
      server?: Server; prompt?: unknown[]; signal?: AbortSignal; session?: string; key?: string; model?: string
    } = {}) {
      const parts: string[] = []
      const done = (async () => {
        const language = await resolve(server, key, model)
        const { stream } = await language.doStream({
          prompt, abortSignal: signal, tools: [{}], headers: { "x-opencode-session-id": session, "x-session-affinity": session },
        })
        for await (const part of stream) parts.push(part)
        return parts.join(" ")
      })().catch((error: Error) => error.message)
      return { parts, done }
    },
  }
}

const login = (id = "login"): Credential => ({ id, access: "kiro-cli" })
const key = (access: string, id = `id-${access}`): Credential => ({ id, access })
/** A login that OpenCode 2 took over from OpenCode 1. */
const imported = (id = "imported"): Credential => ({ id, access: "old-token" })
const live = () => kiros.filter((kiro) => !kiro.shutdown.mock.calls.length).map((kiro) => kiro.account)

const CHANGES: Array<[string, Credential[], Credential[], string | undefined, [string, string]]> = [
  ["login to key", [login()], [key(A)], undefined, ["login", A]],
  ["key to login", [key(A)], [login()], undefined, [A, "login"]],
  ["an imported login to a key", [imported()], [key(A)], undefined, ["login", A]],
  ["key to an imported login", [key(A)], [imported()], undefined, [A, "login"]],
  ["key to another key", [key(A)], [key(B)], undefined, [A, B]],
  ["another key under the same id", [key(A, "one")], [key(B, "one")], undefined, [A, B]],
  ["a removed key to the variable", [key(A)], [], B, [A, B]],
]

test.each(CHANGES)("%s replaces the process and keeps nothing of the old account", async (_name, before, after, variable, [from, to]) => {
  vi.stubEnv("KIRO_API_KEY", variable)
  const host = await createHost({ stored: before })
  expect(await host.send("one").done).toBe(`${from} end`)
  const { instance } = host.settingsOf(host.servers[0]!)
  await host.connect(after)
  expect(host.settingsOf(host.servers[0]!).instance, "models the host cached are dropped").not.toBe(instance)
  expect(kiros[0]!.shutdown).toHaveBeenCalledOnce()
  expect(await host.send("two").done).toBe(`${to} end`)
  expect(await host.send("three").done).toBe(`${to} end`)
  expect(live()).toEqual([to])
  await host.servers[0]!.cleanup()
  for (const kiro of kiros) expect(kiro.shutdown).toHaveBeenCalledOnce()
})

test.each(CHANGES)("%s is noticed by the next request when the event got lost", async (_name, before, after, variable, [from, to]) => {
  vi.stubEnv("KIRO_API_KEY", variable)
  const host = await createHost({ stored: before, options: { discover: false } })
  expect(await host.send("one").done).toBe(`${from} end`)
  const { instance } = host.settingsOf(host.servers[0]!)
  await host.connect(after, { announced: false })
  expect(await host.send("two").done).toBe(`${to} end`)
  expect(live()).toEqual([to])
  expect(host.settingsOf(host.servers[0]!).instance).not.toBe(instance)
})

test("removing the only key ends its process, and a late request with it is refused", async () => {
  const host = await createHost({ stored: [key(A)], options: { discover: false } })
  await host.send("one").done
  await host.connect([])
  expect(kiros[0]!.shutdown).toHaveBeenCalledOnce()
  expect(await host.send("late", { key: A }).done).toBe(ACCOUNT_CHANGED)
  expect(await host.send("late", { key: A, server: await host.open("/new") }).done, "first request of a location").toBe(ACCOUNT_CHANGED)
  expect(kiros).toHaveLength(1)
})

test("a configured apiKey with nothing connected stays what it was", async () => {
  const host = await createHost({ options: { discover: false }, apiKey: A })
  expect(await host.send("one").done).toBe("login end")
  await host.connect([login()])
  expect(await host.send("two").done).toBe("login end")
  expect(live()).toEqual(["login"])
})

test.each<[string, Credential[], Credential[]]>([
  ["another login", [login("one")], [login("two")]],
  ["a new login over an imported one", [imported()], [login()]],
  ["the same key stored again", [key(A, "one")], [key(A, "two")]],
])("%s keeps the process", async (_name, before, after) => {
  const host = await createHost({ stored: before })
  await host.send("one").done
  const { instance } = host.settingsOf(host.servers[0]!)
  await host.connect(after)
  await host.send("two").done
  expect(kiros).toHaveLength(1)
  expect(kiros[0]!.shutdown).not.toHaveBeenCalled()
  expect(kiros[0]!.sent).toHaveLength(2)
  expect(host.settingsOf(host.servers[0]!).instance).toBe(instance)
})

test.each([["login", login(), key(A)], ["key", key(A), login()], ["key", key(A), key(B)]])(
  "switching a %s away and back starts it anew although the host had its model", async (_name, first, second) => {
    const host = await createHost({ stored: [first] })
    const name = first.access === "kiro-cli" ? "login" : first.access
    await host.send("one").done
    await host.connect([second])
    await host.send("two").done
    await host.connect([first])
    expect(await host.send("three").done).toBe(`${name} end`)
    expect(kiros).toHaveLength(3)
    expect(live()).toEqual([name])
  })

test.each([["login", login(), key(A)], ["key", key(A), login()]])(
  "a %s model that the host still hands out is refused and dropped again", async (_name, first, second) => {
    const host = await createHost({ stored: [first] })
    host.keepModels()
    await host.send("one").done
    await host.connect([second])
    await host.connect([first])
    const { instance } = host.settingsOf(host.servers[0]!)
    expect(await host.send("two").done).toBe(ACCOUNT_CHANGED)
    expect(kiros[0]!.sent).toHaveLength(1)
    expect(host.settingsOf(host.servers[0]!).instance).not.toBe(instance)
  })

/** Every account has its own models; `lists` counts the listings of each. */
function modelsByAccount() {
  const lists: string[] = []
  vi.mocked(listModels).mockImplementation(async (options) => {
    const account = (options as { env?: Record<string, string> } | undefined)?.env?.KIRO_API_KEY || "login"
    lists.push(account)
    return [{ modelId: `model-of-${account}`, name: account, runtimeEfforts: [] }]
  })
  return lists
}

test.each<[string, Credential, Credential]>([
  ["login to key", login(), key(A)], ["key to login", key(A), login()], ["key to key", key(A), key(B)],
  ["key to key under the same id", key(A, "one"), key(B, "one")],
])("after a missed %s the next request drops the old list and is judged by the new one", async (_name, first, second) => {
  const lists = modelsByAccount()
  const [from, to] = [first, second].map(({ access }) => access === "kiro-cli" ? "login" : access) as [string, string]
  const host = await createHost({ stored: [first] })
  expect(await host.send("one", { model: `model-of-${from}` }).done).toBe(`${from} end`)
  expect(host.models()).toEqual([`model-of-${from}`])
  await host.connect([second], { announced: false })
  const requests = ["ses_a", "ses_b"].map((session) => host.send("two", { session, model: `model-of-${to}` }).done)
  expect(await Promise.all(requests)).toEqual([`${to} end`, `${to} end`])
  expect(host.models()).toEqual([`model-of-${to}`])
  expect(lists).toEqual([from, to])

  const { instance } = host.settingsOf(host.servers[0]!)
  await host.connect([second])
  await flush()
  expect(lists, "a late event lists once more, like every event").toEqual([from, to, to])
  expect(host.settingsOf(host.servers[0]!).instance).toBe(instance)
  expect(await host.send("three", { model: `model-of-${to}` }).done).toBe(`${to} end`)
  expect(kiros).toHaveLength(2)
  expect(vi.getTimerCount()).toBe(0)
})

test("a listing of the old account that ends after a missed switch is not published", async () => {
  const lists = modelsByAccount()
  const host = await createHost({ stored: [login()] })
  await host.send("one", { model: "model-of-login" }).done
  let answer!: (models: Awaited<ReturnType<typeof listModels>>) => void
  vi.mocked(listModels).mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
  await host.connect([login()])
  await host.connect([key(A)], { announced: false })
  expect(await host.send("two", { model: `model-of-${A}` }).done).toBe(`${A} end`)
  answer([{ modelId: "late", name: "late", runtimeEfforts: [] }])
  await flush()
  expect(host.models()).toEqual([`model-of-${A}`])
  expect(lists).toEqual(["login", A])
})

test("without discovery at setup a missed switch still starts one, and requests alone never do", async () => {
  const lists = modelsByAccount()
  const host = await createHost({ stored: [login()], options: { discover: false } })
  for (const text of ["one", "two"]) expect(await host.send(text).done).toBe("login end")
  expect(lists).toEqual([])
  await host.connect([key(A)], { announced: false })
  expect(await host.send("three", { model: `model-of-${A}` }).done).toBe(`${A} end`)
  expect(lists).toEqual([A])
})

test("a switch between the host's credential read and the first login provider refuses the message", async () => {
  const host = await createHost({ stored: [login()], options: { discover: false } })
  await host.connect([key(A)], { announced: false })
  expect(await host.send("one", { key: "kiro-cli" }).done).toBe(ACCOUNT_CHANGED)
  expect(kiros.flatMap(({ sent }) => sent)).toEqual([])
  expect(await host.send("two").done).toBe(`${A} end`)
})

test("a switch while the login's provider is created refuses the message", async () => {
  const host = await createHost({ stored: [login()], options: { discover: false } })
  const create = vi.mocked(createKiroAcp).getMockImplementation()!
  vi.mocked(createKiroAcp).mockImplementationOnce((settings) => {
    void host.connect([key(A)], { announced: false })
    return create(settings)
  })
  expect(await host.send("one", { key: "kiro-cli" }).done).toBe(ACCOUNT_CHANGED)
  expect(kiros[0]!.sent).toEqual([])
  expect(await host.send("two").done).toBe(`${A} end`)
  expect(live()).toEqual([A])
})

test("a cached login model is refused before the event of the switch has arrived", async () => {
  const host = await createHost({ stored: [login()] })
  expect(await host.send("one").done).toBe("login end")
  await host.connect([key(A)], { announced: false })
  expect(await host.send("two", { key: "kiro-cli" }).done).toBe(ACCOUNT_CHANGED)
  expect(kiros[0]!.sent).toHaveLength(1)
  expect(await host.send("three").done).toBe(`${A} end`)
})

test("a login request that arrives after a key was connected starts no login provider", async () => {
  const host = await createHost({ stored: [key(A)], options: { discover: false } })
  await host.send("one").done
  expect(await host.send("late", { key: "kiro-cli" }).done).toBe(ACCOUNT_CHANGED)
  expect(kiros.map(({ account }) => account)).toEqual([A])
  expect(kiros[0]!.shutdown, "the connected key goes on").not.toHaveBeenCalled()
  expect(await host.send("two").done).toBe(`${A} end`)
})

const never = () => new Promise<never>(() => {})
const locked = async () => { throw new Error("database is locked") }

test.each([
  ["fails", "active", locked], ["never answers", "active", never], ["finds a credential it cannot read", "resolve", locked],
] as const)("the messages of an imported login go on when the connection read %s", async (_name, step, broken) => {
  const host = await createHost({ stored: [imported()], options: { discover: false } })
  const connections = host.servers[0]!.raw.integration.connection
  ;(step === "active" ? connections.active : connections.resolve!).mockImplementation(broken)
  for (const text of ["first", "later"]) {
    let result: unknown
    void host.send(text).done.then((answer) => { result = answer })
    for (let i = 0; i < 4 && !result; i++) { await flush(); await vi.advanceTimersByTimeAsync(2_000) }
    expect(result, text).toBe("login end")
  }
  expect(kiros).toHaveLength(1)
  expect(JSON.stringify([log.mock.calls, vi.mocked(createKiroAcp).mock.calls])).not.toContain("old-token")
})

test.each<[string, string | undefined, "active" | "resolve" | undefined, () => Promise<never>]>([
  ["without an apiKey", undefined, undefined, never],
  ["whose connection read fails", "kiro-cli", "active", locked],
  ["whose connection read never answers", "kiro-cli", "active", never],
  ["whose credential cannot be read", "kiro-cli", "resolve", locked],
  ["whose credential never answers", "kiro-cli", "resolve", never],
  ["of an imported login whose connection read fails", "old-token", "active", locked],
  ["of an imported login whose connection read never answers", "old-token", "active", never],
])("a late login request %s changes nothing for the connected key", async (_name, apiKey, step, broken) => {
  const host = await createHost({ stored: [key(A)] })
  const server = host.servers[0]!
  await host.send("one").done
  const { instance } = host.settingsOf(server)
  const connections = server.raw.integration.connection
  const read = step && (step === "active" ? connections.active : connections.resolve!)
  const works = read?.getMockImplementation()
  read?.mockImplementation(broken)
  let result: unknown
  void server.sdk({ ...host.settingsOf(server), apiKey }).catch((error: Error) => { result = error.message })
  for (let i = 0; i < 4 && !result; i++) { await flush(); await vi.advanceTimersByTimeAsync(2_000) }
  expect(result).toBe(ACCOUNT_CHANGED)
  expect(kiros).toHaveLength(1)
  expect(kiros[0]!.shutdown).not.toHaveBeenCalled()
  expect(host.settingsOf(server).instance).toBe(instance)
  expect(listModels).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
  read?.mockImplementation(works as never)
  expect(await host.send("two").done).toBe(`${A} end`)
  expect(kiros).toHaveLength(1)
})

test.each([["fails", locked], ["never answers", never]])("a login replaced while its last read %s sends nothing", async (_name, broken) => {
  const host = await createHost({ stored: [login()] })
  await host.send("one").done
  const { active } = host.servers[0]!.raw.integration.connection
  let end!: () => void
  active.mockImplementationOnce(() => new Promise((_resolve, reject) => { end = () => void broken().catch(reject) }))
  const late = host.send("two")
  await flush()
  await host.connect([key(A)])
  end()
  await flush()
  await vi.advanceTimersByTimeAsync(2_000)
  expect(await late.done).toBe(ACCOUNT_CHANGED)
  expect(kiros[0]!.sent).toHaveLength(1)
  await flush()
  expect(kiros[0]!.shutdown, "the refused message no longer counts as running").toHaveBeenCalledOnce()
})

test("two simultaneous first requests share one provider and wait for the old process", async () => {
  hanging = true
  const host = await createHost({ stored: [login()] })
  await host.send("one").done
  await host.connect([key(A)], { announced: false })
  const requests = [host.send("two", { session: "ses_a" }), host.send("three", { session: "ses_b" })]
  await flush()
  expect(kiros.map(({ account, sent }) => [account, sent.length])).toEqual([["login", 1], [A, 0]])
  expect(verifyAuthAsync, "only by the new discovery, not yet by a request").toHaveBeenCalledOnce()
  kiros[0]!.exit()
  expect(await Promise.all(requests.map(({ done }) => done))).toEqual([`${A} end`, `${A} end`])
  expect(vi.mocked(verifyAuthAsync).mock.calls.length, "requests check after the wait").toBeGreaterThan(1)
  expect(kiros).toHaveLength(2)
  expect(kiros[0]!.shutdown).toHaveBeenCalledOnce()
})

test("a running answer ends before its process does, and the waiting message follows", async () => {
  holding = true
  const host = await createHost({ stored: [login()] })
  const first = host.send("one")
  await flush()
  await host.connect([key(A)])
  holding = false
  const second = host.send("two", { session: "ses_b" })
  await vi.advanceTimersByTimeAsync(BOUND_MS - 1)
  await flush()
  expect(kiros[0]!.shutdown).not.toHaveBeenCalled()
  expect(second.parts).toEqual([])
  kiros[0]!.finish[0]!()
  expect(await first.done).toBe("login end")
  expect(await second.done).toBe(`${A} end`)
  expect(kiros[0]!.shutdown).toHaveBeenCalledOnce()
})

test("an answer that outlasts the wait is left alone; the waiting message is refused", async () => {
  holding = true
  const host = await createHost({ stored: [login()] })
  const first = host.send("one")
  await flush()
  await host.connect([key(A)])
  holding = false
  const second = host.send("two", { session: "ses_b" })
  await flush()
  await vi.advanceTimersByTimeAsync(BOUND_MS)
  expect(await second.done).toBe(STILL_ANSWERING)
  expect(kiros[0]!.shutdown).not.toHaveBeenCalled()
  expect(kiros[1]!.sent).toEqual([])
  kiros[0]!.finish[0]!()
  expect(await first.done).toBe("login end")
  expect(await host.send("three", { session: "ses_b" }).done).toBe(`${A} end`)
  expect(kiros[0]!.shutdown).toHaveBeenCalledOnce()
})

test.each([
  ["exits later", true],
  ["never exits", false],
])("an answer that ends late leaves its process the full time to exit: it %s", async (_name, exits) => {
  holding = hanging = true
  const host = await createHost({ stored: [login()] })
  const first = host.send("one")
  await flush()
  await host.connect([key(A)])
  holding = false
  const second = host.send("two", { session: "ses_b" })
  await flush()
  await vi.advanceTimersByTimeAsync(BOUND_MS - 100)
  kiros[0]!.finish[0]!()
  expect(await first.done).toBe("login end")
  await flush()
  expect(kiros[0]!.shutdown).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(BOUND_MS - 1)
  await flush()
  expect(second.parts, "the old process may still hold the session").toEqual([])
  if (exits) kiros[0]!.exit()
  else await vi.advanceTimersByTimeAsync(1)
  expect(await second.done).toBe(`${A} end`)
})

test("a process that does not exit holds up one message, not the next ones", async () => {
  hanging = true
  const host = await createHost({ stored: [login()] })
  await host.send("one").done
  await host.connect([key(A)])
  const second = host.send("two")
  await flush()
  await vi.advanceTimersByTimeAsync(BOUND_MS - 1)
  await flush()
  expect(second.parts).toEqual([])
  await vi.advanceTimersByTimeAsync(1)
  expect(await second.done).toBe(`${A} end`)
  expect(await host.send("three").done).toBe(`${A} end`)
  hanging = false
  const cleanup = host.servers[0]!.cleanup()
  kiros[0]!.exit()
  await cleanup
  expect(kiros[0]!.shutdown).toHaveBeenCalledOnce()
})

test.each(["the request's signal", "the host's event"])("an interrupt by %s ends the wait and sends nothing", async (by) => {
  hanging = true
  const host = await createHost({ stored: [login()] })
  await host.send("one").done
  await host.connect([key(A)])
  const abort = new AbortController()
  const second = host.send("two", { signal: abort.signal })
  await flush()
  if (by === "the host's event") {
    host.servers[0]!.push({ type: "session.execution.interrupted", created: Date.now(), data: { sessionID: "ses_a", reason: "user" } })
  } else abort.abort(new Error("stopped"))
  expect(await second.done).toMatch(/stopped|cancelled/)
  kiros[0]!.exit()
  await flush()
  expect(kiros[1]!.sent).toEqual([])
  expect(vi.getTimerCount()).toBe(0)
})

test("an open tool call survives the switch: the host session goes on and the new account gets the result", async () => {
  const host = await createHost({ stored: [login()] })
  const user = { role: "user", content: "one" }
  await host.send("one", { prompt: [user] }).done
  await host.servers[0]!.startTool("call-1", "ses_a")
  // Like the SDK, which cancels a tool call it still holds when it is shut down.
  const { cancelTool } = kiros[0]!
  kiros[0]!.shutdown.mockImplementation(async () => { cancelTool!("call-1") })
  await host.connect([key(A)])
  expect(kiros[0]!.shutdown).toHaveBeenCalledOnce()
  const prompt = [user, { role: "assistant", content: "call-1" }, { role: "tool", content: "result" }]
  expect(await host.send("", { prompt }).done).toBe(`${A} end`)
  expect(kiros[1]!.sent[0]).toMatchObject({ prompt, headers: { "x-session-affinity": "ses_a" } })
  expect(host.servers[0]!.interrupt).not.toHaveBeenCalled()
  await host.servers[0]!.startTool("call-1", "ses_a")
  expect(log.mock.calls.flat().join("\n"), "no refusal is kept for the call").not.toContain("cancelled tool")
})

test("while a replaced provider still answers, Kiro's own cancellation stops the OpenCode tool", async () => {
  holding = true
  const host = await createHost({ stored: [login()] })
  const first = host.send("one")
  await flush()
  await host.servers[0]!.startTool("call-1", "ses_a")
  await host.connect([key(A)])
  kiros[0]!.cancelTool!("call-1")
  await flush()
  expect(host.servers[0]!.interrupt).toHaveBeenCalledExactlyOnceWith({ sessionID: "ses_a" })
  kiros[0]!.finish[0]!()
  await first.done
  await flush()
  expect(kiros[0]!.cancelTool).toBeUndefined()
  expect(kiros[0]!.stall).toBeUndefined()
})

test.each(["while its answer runs", "while its process ends"])("a replaced provider is shut down once when the plugin is disposed %s", async (when) => {
  holding = when === "while its answer runs"
  hanging = !holding
  const host = await createHost({ stored: [login()] })
  const first = host.send("one")
  await flush()
  await host.connect([key(A)])
  expect(kiros[0]!.shutdown).toHaveBeenCalledTimes(holding ? 0 : 1)
  const cleanup = host.servers[0]!.cleanup()
  await flush()
  kiros[0]!.exit()
  await cleanup
  await first.done
  await flush()
  expect(kiros[0]!.shutdown).toHaveBeenCalledOnce()
})

test("every location replaces its own process", async () => {
  const host = await createHost({ stored: [login()], directories: ["/one", "/two"] })
  for (const server of host.servers) await host.send("one", { server }).done
  await host.connect([key(A)])
  for (const kiro of kiros) expect(kiro.shutdown).toHaveBeenCalledOnce()
  for (const server of host.servers) expect(await host.send("two", { server }).done).toBe(`${A} end`)
  await host.servers[0]!.cleanup()
  expect(live(), "the other location keeps working").toEqual([A])
  expect(await host.send("three", { server: host.servers[1]! }).done).toBe(`${A} end`)
})

test.each(["v2", "v3"].flatMap((engine) => [[engine, login(), key(A)], [engine, key(A), login()]] as const))(
  "on %s the new account continues the same session with its whole history once the old process is gone (%j to %j)",
  async (engine, first, second) => {
    hanging = true
    const host = await createHost({ stored: [first], options: { engine } })
    const user = { role: "user", content: "one" }
    await host.send("", { prompt: [user] }).done
    await host.connect([second])
    const prompt = [user, { role: "assistant", content: "answer" }, { role: "user", content: "two" }]
    const next = host.send("", { prompt })
    await flush()
    expect(kiros[1]!.sent).toEqual([])
    kiros[0]!.exit()
    await next.done
    expect(kiros[1]!.sent[0]!.prompt).toEqual(prompt)
    expect(kiros[1]!.sent[0]!.headers).toEqual(kiros[0]!.sent[0]!.headers)
    const [before, after] = vi.mocked(createKiroAcp).mock.calls.map(([settings]) => settings)
    expect({ ...after, env: undefined }, "only the environment differs").toEqual({ ...before, env: undefined })
  })

test("with nothing replaced a request passes without a promise", () => {
  const sdk = { shutdown: vi.fn(async () => {}) } as unknown as KiroACPProvider
  const handover = createHandover(new Set([sdk]), new Map(), () => {})
  const gate = handover.gate(handover.add(sdk, { account: { type: "login" }, env: undefined, checked: new Set() }))
  expect(gate.enter({}, new AbortController().signal)).toBeUndefined()
})

test("a stall shown for a replaced provider still ends, a new one is not shown", async () => {
  const { registerAisdkHook, createAisdkResources } = await import("../src/server/aisdk")
  const resources = createAisdkResources()
  const stalled = vi.fn(() => true)
  resources.stalled = stalled
  const hooks = new Map<string, (event: unknown) => Promise<void>>()
  const context = { aisdk: { hook: async (name: string, hook: (event: unknown) => Promise<void>) => {
    hooks.set(name, hook)
    return { dispose: async () => {} }
  } } }
  hanging = true
  const dispose = await registerAisdkHook(context as never, resources, { agent: "opencode", mcpTimeout: 45, discover: false })
  await hooks.get("sdk")!({ package: "kiro-acp-ai-provider", options: {}, model: {} })
  const { stall } = kiros[0]!
  resources.connected!({ type: "key", key: A })
  expect(stall!({ id: "1", state: "start" })).toBe(false)
  expect(stall!({ id: "1", state: "change" })).toBe(false)
  expect(stalled).not.toHaveBeenCalled()
  stall!({ id: "1", state: "end" })
  expect(stalled).toHaveBeenCalledExactlyOnceWith({ id: "1", state: "end" })
  await flush()
  kiros[0]!.exit()
  await dispose()
})
