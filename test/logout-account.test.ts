import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { listModels, verifyAuthAsync } from "kiro-acp-ai-provider"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { LOGOUT_FOLLOW_UP_MS, LOGOUT_MEMO_MS, registerLogoutDetector } from "../src/server/logout"
import { createLogoutWatcher, LOGOUT_DIALOG_KEY_MESSAGE, LOGOUT_DIALOG_MESSAGE, LOGOUT_DIALOG_TITLE, PROVIDER_CONNECT_COMMAND } from "../src/tui/logout"
import { flush, setupServer } from "./helpers/server-harness"

// One mock for every copy of the plugin's modules.
const sdk = vi.hoisted(() => ({ createKiroAcp: vi.fn(), listModels: vi.fn(), verifyAuthAsync: vi.fn() }))
vi.mock("kiro-acp-ai-provider", () => sdk)

const KEY = "made-up-key-a"
const whoami = vi.mocked(verifyAuthAsync)
let log: ReturnType<typeof vi.spyOn>
/** whether the simulated kiro-cli has a login of its own */
let loggedIn: boolean
/** homes in which it has one, besides that */
let homes: Array<string | undefined>
let data: string

beforeEach(() => {
  data = mkdtempSync(join(tmpdir(), "kiro-key-"))
  vi.stubEnv("XDG_DATA_HOME", data)
  vi.stubEnv("KIRO_API_KEY", undefined)
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
  log = vi.spyOn(console, "error").mockImplementation(() => {})
  loggedIn = false
  homes = []
  vi.mocked(listModels).mockReset().mockResolvedValue([])
  // Like kiro-cli, a key in the environment passes for an account.
  whoami.mockReset().mockImplementation(async (options) => Object.freeze({
    installed: true, authenticated: loggedIn || homes.includes(options?.env?.HOME) || Boolean(options?.env?.KIRO_API_KEY ?? process.env.KIRO_API_KEY),
  }))
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(data, { recursive: true, force: true, maxRetries: 3 })
})

type Kind = "login" | "key" | "unreadable"

/** The server and TUI halves over one credential store; `method: false` is a host that does not name the kind of a connection, `id: false` one whose active connection has no id. */
async function setup({ stored = [], method = true, id = true, tui = true, configuredEnv, options = { discover: false } }: {
  stored?: Array<[id: string, kind: Kind]>
  method?: boolean
  id?: boolean
  tui?: boolean
  configuredEnv?: Record<string, string>
  options?: Record<string, unknown>
}) {
  const credentials = [...stored]
  const connections = () => [
    ...credentials.map(([id, kind]) => ({
      type: "credential", id, label: id, ...(method && kind !== "unreadable" ? { method: kind === "login" ? "oauth" : "key" } : {}),
    })),
    ...(process.env.KIRO_API_KEY ? [{ type: "env", name: "KIRO_API_KEY" }] : []),
  ]
  const server = await setupServer(options, "/project", undefined, () => id ? connections()[0] : { ...connections()[0], id: undefined }, {
    connections,
    configuredEnv,
    resolve: async (connection) => {
      const { type, id } = connection as { type: string; id?: string }
      if (type === "env") return { type: "key", key: process.env.KIRO_API_KEY }
      const kind = credentials.find((credential) => credential[0] === id)?.[1]
      if (kind === "unreadable") throw new Error("cannot decrypt")
      return kind && (kind === "key" ? { type: "key", key: KEY } : { type: "oauth", access: "kiro-cli" })
    },
  })
  const changed = () => server.push({ type: "credential.switched", data: { integrationID: "kiro", credentialID: null } })
  const remove = vi.fn(async ({ credentialID }: { credentialID: string }) => {
    credentials.splice(credentials.findIndex(([id]) => id === credentialID), 1)
    changed()
    // The next connection is active before the TUI removes another one.
    await flush()
  })
  const answers: Array<(value: boolean) => void> = []
  const dispatch = vi.fn()
  const confirm = vi.fn((_options: { title: string; message: string }) => new Promise<boolean>((resolve) => { answers.push(resolve) }))
  const watcher = createLogoutWatcher({
    location: undefined,
    client: { credential: { remove } },
    data: { location: { integration: {
      invalidate: () => {}, sync: async () => {},
      list: () => [{ id: "kiro", metadata: server.metadata(), connections: connections() }],
    } } },
    ui: { dialog: { confirm } },
    keymap: { dispatch },
  })
  let open = tui
  server.raw.integration.reload.mockImplementation(async () => { if (open) watcher.handle({}) })
  const settle = async () => { for (let i = 0; i < 6; i++) await flush() }
  return {
    server, credentials, remove, dispatch, confirm, answers, settle,
    openTui: async () => { open = true; watcher.handle({}); await settle() },
    flag: () => server.metadata()?.kiroLoggedOut,
    step: async () => { expect(server.step()).toBeUndefined(); await settle() },
    followUp: async () => { await vi.advanceTimersByTimeAsync(LOGOUT_FOLLOW_UP_MS); await settle() },
    add: async (id: string, kind: Kind) => { credentials.unshift([id, kind]); changed(); await settle() },
    answer: async (value: boolean) => { answers.shift()!(value); await settle() },
  }
}

describe.each([true, false])("a host that names the kind of a connection: %s", (method) => {
  test("a stored key is never checked or flagged, also right after a restart without discovery", async () => {
    const host = await setup({ stored: [["key", "key"], ["login", "login"]], method })
    await host.step()
    await host.step()
    expect(whoami).not.toHaveBeenCalled()
    expect(host.flag()).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  test("a confirmed logout removes every stale login and leaves a pasted key, which takes over", async () => {
    const host = await setup({ stored: [["one", "login"], ["two", "login"], ["key", "key"]], method })
    await host.step()
    expect(host.flag()).toEqual({ stage: "suspected", credentialIDs: ["one", "two"] })
    await host.followUp()
    expect(host.remove.mock.calls).toEqual([[{ credentialID: "one" }], [{ credentialID: "two" }]])
    expect(host.credentials).toEqual([["key", "key"]])
    expect(host.flag()).toBeUndefined()
    expect(host.confirm).toHaveBeenCalledExactlyOnceWith({ title: LOGOUT_DIALOG_TITLE, message: LOGOUT_DIALOG_KEY_MESSAGE })
    await host.answer(true)
    expect(host.dispatch, "a new login is one step away although the flag is gone").toHaveBeenCalledExactlyOnceWith(PROVIDER_CONNECT_COMMAND)
    expect(host.credentials).toEqual([["key", "key"]])
  })

  test.each([true, false])("answering %s before the key took over removes only the stale login", async (answer) => {
    const host = await setup({ stored: [["login", "login"], ["key", "key"]], method })
    await host.step()
    await host.answer(answer)
    expect(host.credentials).toEqual(answer ? [["key", "key"]] : [["login", "login"], ["key", "key"]])
    expect(host.dispatch).toHaveBeenCalledTimes(answer ? 1 : 0)
    await host.followUp()
    expect(host.credentials).toEqual([["key", "key"]])
    expect(host.confirm).toHaveBeenCalledOnce()
  })

  test.each([
    ["alone", []],
    ["beside a key", [["key", "key"]]],
  ] as Array<[string, Array<[string, Kind]>]>)("a TUI opened after a confirmed logout removes a login only when asked to (%s)", async (_name, others) => {
    const host = await setup({ stored: [["login", "login"], ...others], method, tui: false })
    await host.step()
    await host.followUp()
    expect(host.flag()).toEqual({ stage: "confirmed", credentialIDs: ["login"] })
    // The user may have logged in again in a terminal; no message has told the server yet.
    loggedIn = true
    await host.openTui()
    expect(host.credentials).toEqual([["login", "login"], ...others])
    // The login stays connected, so the dialog does not say that the key takes over.
    expect(host.confirm).toHaveBeenCalledExactlyOnceWith({ title: LOGOUT_DIALOG_TITLE, message: LOGOUT_DIALOG_MESSAGE })
    await host.answer(false)
    await host.openTui()
    expect(host.credentials).toEqual([["login", "login"], ...others])
    await host.step()
    expect(host.flag()).toBeUndefined()
    expect(host.remove).not.toHaveBeenCalled()
  })

  test("confirming in a TUI opened after a confirmed logout removes the login and opens the connect dialog", async () => {
    const host = await setup({ stored: [["login", "login"], ["key", "key"]], method, tui: false })
    await host.step()
    await host.followUp()
    await host.openTui()
    await host.answer(true)
    expect(host.credentials).toEqual([["key", "key"]])
    expect(host.dispatch).toHaveBeenCalledExactlyOnceWith(PROVIDER_CONNECT_COMMAND)
  })

  test("a stale login is flagged and removed although the server has the variable, which takes over", async () => {
    vi.stubEnv("KIRO_API_KEY", KEY)
    const host = await setup({ stored: [["login", "login"]], method })
    await host.step()
    await host.followUp()
    // Discovery checks the key that took over on its own, so only the two before it count.
    expect(whoami.mock.calls.slice(0, 2)).toEqual(Array(2).fill([{ fresh: true, env: { KIRO_API_KEY: "" } }]))
    expect(host.credentials).toEqual([])
    expect(host.flag()).toBeUndefined()
    expect(host.confirm).toHaveBeenCalledExactlyOnceWith({ title: LOGOUT_DIALOG_TITLE, message: LOGOUT_DIALOG_KEY_MESSAGE })
    await host.answer(true)
    expect(host.dispatch).toHaveBeenCalledExactlyOnceWith(PROVIDER_CONNECT_COMMAND)
    whoami.mockClear()
    await host.step()
    expect(whoami).not.toHaveBeenCalled()
  })

  test("a pasted key ends a published flag and its open dialog without another message", async () => {
    const host = await setup({ stored: [["login", "login"]], method })
    await host.step()
    expect(host.answers).toHaveLength(1)
    await host.add("key", "key")
    expect(host.flag()).toBeUndefined()
    expect(vi.getTimerCount(), "the follow-up is cancelled").toBe(0)
    await host.answer(true)
    expect(host.remove).not.toHaveBeenCalled()
    expect(host.dispatch).not.toHaveBeenCalled()
    whoami.mockClear()
    await host.followUp()
    expect(whoami).not.toHaveBeenCalled()
  })

  test("a credential that cannot be classified is not named", async () => {
    const host = await setup({ stored: [["login", "login"], ["broken", "unreadable"]], method })
    await host.step()
    expect(host.flag()).toEqual({ stage: "suspected", credentialIDs: ["login"] })
    await host.followUp()
    expect(host.credentials).toEqual([["broken", "unreadable"]])
    await host.step()
    expect(whoami).toHaveBeenCalledTimes(2)
  })
})

test("without another connection the flag stays, so the open dialog still leads to the connect dialog", async () => {
  const host = await setup({ stored: [["one", "login"], ["two", "login"]] })
  await host.step()
  await host.followUp()
  expect(host.credentials).toEqual([])
  expect(host.flag()).toEqual({ stage: "confirmed", credentialIDs: ["one", "two"] })
  await host.answer(true)
  expect(host.dispatch).toHaveBeenCalledExactlyOnceWith(PROVIDER_CONNECT_COMMAND)
  expect(host.confirm).toHaveBeenCalledExactlyOnceWith({ title: LOGOUT_DIALOG_TITLE, message: LOGOUT_DIALOG_MESSAGE })
})

test("confirming before the follow-up asks nothing more without a connection and keeps the flag", async () => {
  const host = await setup({ stored: [["login", "login"]] })
  await host.step()
  await host.answer(true)
  expect(host.credentials).toEqual([])
  expect(host.dispatch).toHaveBeenCalledExactlyOnceWith(PROVIDER_CONNECT_COMMAND)
  await host.followUp()
  expect(whoami).toHaveBeenCalledOnce()
  expect(host.flag()).toEqual({ stage: "suspected", credentialIDs: ["login"] })
})

test("a login the flag does not name clears it", async () => {
  const host = await setup({ stored: [["old", "login"]] })
  await host.step()
  loggedIn = true
  await host.add("new", "login")
  expect(host.flag()).toBeUndefined()
  await host.step()
  expect(host.flag()).toBeUndefined()
  expect(whoami).toHaveBeenCalledTimes(2)
})

test.each<[string, string | undefined, Record<string, string> | undefined, object]>([
  ["nowhere", undefined, undefined, {}],
  ["nowhere, with other configured entries", undefined, { HOME: "/kiro" }, {}],
  ["in the server", KEY, { HOME: "/kiro" }, { env: { HOME: "/kiro", KIRO_API_KEY: "" } }],
  ["in the configured env", undefined, { KIRO_API_KEY: KEY }, { env: { KIRO_API_KEY: "" } }],
])("a working login is never flagged with the variable %s", async (_where, variable, configuredEnv, env) => {
  vi.stubEnv("KIRO_API_KEY", variable)
  loggedIn = true
  const host = await setup({ stored: [["login", "login"]], configuredEnv, options: {} })
  await host.step()
  await host.step()
  expect(whoami.mock.calls).toStrictEqual([[{ fresh: true, ...env }]])
  expect(host.server.raw.integration.reload).not.toHaveBeenCalled()
  expect(host.flag()).toBeUndefined()
})

const SERVER = [{ fresh: true }]
const elsewhere = (home: string) => [{ fresh: true, env: { HOME: home } }]

test("a login is logged out only if kiro-cli says so in the server's and the configured environment", async () => {
  const host = await setup({ stored: [["login", "login"]], configuredEnv: { HOME: "/a" } })
  await host.step()
  // The first place is asked again: a login can be made there while the others answer.
  const check = [SERVER, elsewhere("/a"), SERVER]
  expect(whoami.mock.calls).toStrictEqual(check)
  expect(host.flag()).toEqual({ stage: "suspected", credentialIDs: ["login"] })
  await host.followUp()
  expect(whoami.mock.calls).toStrictEqual([...check, ...check])
  expect(host.credentials).toEqual([])
})

test.each<[string, string | undefined, string | undefined]>([
  ["the server's HOME", undefined, undefined],
  ["the server's HOME, with the variable set", undefined, KEY],
  ["the configured HOME", "/a", undefined],
  ["the configured HOME, with the variable set", "/a", KEY],
])("a login that works in %s is neither flagged nor removed", async (_where, home, variable) => {
  vi.stubEnv("KIRO_API_KEY", variable)
  homes = [home]
  const host = await setup({ stored: [["login", "login"]], configuredEnv: { HOME: "/a" } })
  await host.step()
  await host.followUp()
  expect(host.flag()).toBeUndefined()
  expect(host.credentials).toEqual([["login", "login"]])
})

test.each<Awaited<ReturnType<typeof verifyAuthAsync>>>([
  { installed: true, authenticated: false, inconclusive: true },
  { installed: false, authenticated: false },
])("no answer from the configured environment is no logout: %j", async (status) => {
  const host = await setup({ stored: [["login", "login"]], configuredEnv: { HOME: "/a" } })
  whoami.mockResolvedValueOnce({ installed: true, authenticated: false }).mockResolvedValueOnce(status)
  await host.step()
  expect(whoami).toHaveBeenCalledTimes(2)
  expect(host.flag()).toBeUndefined()
})

test("a login made while another environment answers is neither flagged nor removed", async () => {
  const host = await setup({ stored: [["login", "login"]], configuredEnv: { HOME: "/a" } })
  await host.step()
  expect(host.flag()).toEqual({ stage: "suspected", credentialIDs: ["login"] })
  const out = { installed: true, authenticated: false }
  whoami.mockResolvedValueOnce(out).mockImplementationOnce(async () => { loggedIn = true; return out })
  await host.followUp()
  expect(host.flag()).toBeUndefined()
  expect(host.credentials).toEqual([["login", "login"]])
})

test("a project keeps the login of another open one with its own HOME", async () => {
  homes = ["/b"]
  const other = await setup({ stored: [["login", "login"]], configuredEnv: { HOME: "/b" } })
  const host = await setup({ stored: [["login", "login"]], configuredEnv: { HOME: "/a" } })
  await host.step()
  await host.followUp()
  expect(host.credentials).toEqual([["login", "login"]])
  expect(host.flag()).toBeUndefined()

  await other.server.cleanup()
  await vi.advanceTimersByTimeAsync(LOGOUT_MEMO_MS)
  await host.step()
  expect(host.flag(), "a closed project no longer counts").toEqual({ stage: "suspected", credentialIDs: ["login"] })
})

describe("a project for which the host loaded the plugin's modules again", () => {
  const OPEN_PROJECTS = Symbol.for("opencode-kiro.open-projects")
  const FLAG = { stage: "suspected", credentialIDs: ["login"] }
  const closing: Array<() => Promise<void>> = []
  afterEach(async () => { for (const close of closing.splice(0)) await close() })

  async function openElsewhere(env: () => Promise<Record<string, string> | undefined>) {
    vi.resetModules()
    const copy = await import("../src/server/logout")
    expect(copy.registerLogoutDetector).not.toBe(registerLogoutDetector)
    const get = vi.fn(async () => ({ data: { settings: { env: await env() } } }))
    const context = {
      provider: { get },
      session: { hook: async () => ({ dispose: async () => {} }) },
      event: { subscribe: ({ signal }: { signal: AbortSignal }) => (async function* () {
        await new Promise((resolve) => { signal.addEventListener("abort", resolve) })
      })() },
    } as unknown as Plugin.Context
    const detector = copy.createLogoutDetector(copy.createLogoutState(), { context, reload: async () => {} })
    const close = await copy.registerLogoutDetector(context, detector, "kiro")
    closing.push(close)
    return { get, close }
  }

  test("keeps its login while it is open and is not asked once it is closed", async () => {
    homes = ["/b"]
    const other = await openElsewhere(async () => ({ HOME: "/b" }))
    const host = await setup({ stored: [["login", "login"]], configuredEnv: { HOME: "/a" } })
    await host.step()
    await host.followUp()
    expect(host.flag()).toBeUndefined()
    expect(host.credentials).toEqual([["login", "login"]])

    await other.close()
    other.get.mockClear()
    await vi.advanceTimersByTimeAsync(LOGOUT_MEMO_MS)
    await host.step()
    expect(host.flag()).toEqual(FLAG)
    expect(other.get).not.toHaveBeenCalled()
  })

  test.each<[string, () => Promise<undefined>]>([
    ["a configured env", async () => undefined],
    ["the Kiro provider", async () => { throw new Error("Provider not found: kiro") }],
  ])("costs no further check without %s", async (_what, env) => {
    await openElsewhere(env)
    const host = await setup({ stored: [["login", "login"]] })
    await host.step()
    expect(whoami.mock.calls).toStrictEqual([SERVER])
    expect(host.flag()).toEqual(FLAG)
  })

  test.each<[string, () => Promise<never>]>([
    ["fails", async () => { throw new Error("location is closed") }],
    ["hangs", () => new Promise(() => {})],
  ])("whose configuration read %s blocks neither a check nor counts as logged out", async (_how, broken) => {
    let read: () => Promise<Record<string, string> | undefined> = broken
    await openElsewhere(() => read())
    const host = await setup({ stored: [["login", "login"]] })
    await host.step()
    await vi.advanceTimersByTimeAsync(2_000)
    await host.settle()
    expect(host.flag()).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)

    read = async () => undefined
    await host.step()
    expect(host.flag()).toEqual(FLAG)
    read = broken
    for (let i = 0; i < 2; i++) {
      await host.followUp()
      await vi.advanceTimersByTimeAsync(2_000)
      await host.settle()
    }
    expect(host.flag()).toEqual(FLAG)
    expect(host.credentials).toEqual([["login", "login"]])
    expect(vi.getTimerCount(), "the follow-up gives up after one more try").toBe(0)
  })

  test.each([
    ["foreign", { value: "foreign", writable: true }],
    ["foreign and read-only", { value: "foreign", writable: false }],
    ["null", { value: null, writable: true }],
  ])("opens and closes with a %s value in the shared place", async (_kind, property) => {
    const before = Object.getOwnPropertyDescriptor(globalThis, OPEN_PROJECTS)!
    Object.defineProperty(globalThis, OPEN_PROJECTS, { ...property, configurable: true })
    try {
      const other = await openElsewhere(async () => undefined)
      await expect(other.close()).resolves.toBeUndefined()
    } finally {
      Object.defineProperty(globalThis, OPEN_PROJECTS, before)
    }
  })

  test("a foreign entry in the shared place is no answer", async () => {
    const projects = (globalThis as unknown as Record<symbol, Set<unknown>>)[OPEN_PROJECTS]!
    projects.add("foreign")
    try {
      const host = await setup({ stored: [["login", "login"]] })
      await host.step()
      expect(host.flag()).toBeUndefined()
      expect(log).not.toHaveBeenCalled()
    } finally {
      projects.delete("foreign")
    }
  })
})

test.each<[string | undefined, Record<string, string> | undefined, object]>([
  [undefined, undefined, {}],
  [undefined, {}, {}],
  [KEY, undefined, { env: { KIRO_API_KEY: "" } }],
  [undefined, { KIRO_API_KEY: KEY }, { env: { KIRO_API_KEY: "" } }],
])("without another place for a login each check of a stale one asks once (variable %s, configured %j)", async (variable, configuredEnv, env) => {
  vi.stubEnv("KIRO_API_KEY", variable)
  const host = await setup({ stored: [["login", "login"]], configuredEnv })
  await host.step()
  expect(whoami.mock.calls).toStrictEqual([[{ fresh: true, ...env }]])
})

test("an active login without an id leads to no automatic removal", async () => {
  const host = await setup({ stored: [["new", "login"], ["key", "key"]], id: false })
  await host.step()
  await host.followUp()
  expect(host.flag()).toEqual({ stage: "confirmed" })
  expect(host.remove).not.toHaveBeenCalled()
})

test("confirming the dialog of a login a key replaced opens nothing once a login is connected again", async () => {
  const host = await setup({ stored: [["old", "login"], ["key", "key"]] })
  await host.step()
  await host.followUp()
  expect(host.credentials).toEqual([["key", "key"]])
  await host.add("new", "login")
  await host.answer(true)
  expect(host.dispatch).not.toHaveBeenCalled()
  expect(host.credentials).toEqual([["new", "login"], ["key", "key"]])
})

test.each([
  ["with its event", true],
  ["without one", false],
])("a negative answer that arrives after a switch to a key is dropped (%s)", async (_name, event) => {
  const host = await setup({ stored: [["login", "login"]] })
  let answer!: (status: { installed: boolean; authenticated: boolean }) => void
  whoami.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
  await host.step()
  if (event) await host.add("key", "key")
  else host.credentials.unshift(["key", "key"])
  answer({ installed: true, authenticated: false })
  await host.settle()
  expect(host.flag()).toBeUndefined()
  expect(host.server.raw.integration.reload).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

test("a follow-up that finds no working kiro-cli ends the check, also when the SDK calls it inconclusive", async () => {
  const host = await setup({ stored: [["login", "login"]] })
  await host.step()
  expect(host.flag()).toEqual({ stage: "suspected", credentialIDs: ["login"] })
  whoami.mockResolvedValueOnce({ installed: false, authenticated: false, inconclusive: true })
  await host.followUp()
  expect(vi.getTimerCount(), "no further follow-up").toBe(0)
  expect(host.flag()).toEqual({ stage: "suspected", credentialIDs: ["login"] })
  expect(host.remove).not.toHaveBeenCalled()
  await host.step()
  expect(whoami, "the next message checks again").toHaveBeenCalledTimes(3)
})

test("a follow-up dropped after a missed switch does not block later checks", async () => {
  const host = await setup({ stored: [["one", "login"], ["two", "login"]] })
  await host.step()
  let answer!: (status: { installed: boolean; authenticated: boolean }) => void
  whoami.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
  await host.followUp()
  host.credentials.reverse()
  answer({ installed: true, authenticated: false })
  await host.settle()
  expect(host.flag()).toEqual({ stage: "suspected", credentialIDs: ["one", "two"] })
  await host.step()
  expect(whoami).toHaveBeenCalledTimes(3)
  expect(host.credentials).toEqual([])
})

test.each(["the next message", "a renewed event stream"])("a switch to a key whose event was missed clears the flag with %s", async (source) => {
  const host = await setup({ stored: [["login", "login"]] })
  await host.step()
  await host.answer(false)
  host.credentials.unshift(["key", "key"])
  if (source === "the next message") {
    await host.followUp()
  } else {
    for (const stream of host.server.streams.splice(0)) stream.end()
    await flush()
    await vi.advanceTimersByTimeAsync(1_000)
    host.server.push({ type: "session.idle", data: {} })
    await host.settle()
  }
  expect(host.flag()).toBeUndefined()
  expect(host.remove).not.toHaveBeenCalled()
  expect(whoami).toHaveBeenCalledOnce()
})

test.each<[string, string | undefined, Array<[string, Kind]>]>([
  ["the variable", KEY, []],
  ["a blank variable", "  ", []],
  ["an unreadable credential", undefined, [["broken", "unreadable"]]],
  ["no connection", undefined, []],
])("%s starts no check", async (_name, variable, stored) => {
  vi.stubEnv("KIRO_API_KEY", variable)
  const host = await setup({ stored })
  await host.step()
  expect(whoami).not.toHaveBeenCalled()
  expect(host.flag()).toBeUndefined()
  expect(log).not.toHaveBeenCalled()
})

test("a failing connection read or credential list neither rejects nor names a key", async () => {
  const host = await setup({ stored: [["login", "login"], ["key", "key"]], method: false })
  host.server.raw.integration.connection.active.mockRejectedValueOnce(new Error("database is locked"))
  await host.step()
  expect(whoami).not.toHaveBeenCalled()
  expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("database is locked"))
  host.server.raw.integration.list.mockRejectedValueOnce(new Error("database is locked"))
  await host.step()
  expect(host.flag()).toEqual({ stage: "suspected", credentialIDs: ["login"] })
})

test("events of other integrations read no connection", async () => {
  const host = await setup({ stored: [["login", "login"]] })
  await host.step()
  const { active } = host.server.raw.integration.connection
  active.mockClear()
  host.server.push({ type: "credential.switched", data: { integrationID: "other", credentialID: null } })
  await host.settle()
  expect(active).not.toHaveBeenCalled()
})
