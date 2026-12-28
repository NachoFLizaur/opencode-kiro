import type { Plugin } from "@opencode/plugin"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { accountEnv, configuredEnv, connectedAccount, requestedAccount, verifyAccount } from "../src/server/account"
import { ACCOUNT_CHANGED, STARTUP_CHECK_FAILED } from "../src/server/startup"

const KEY = "made-up-key-a"
const KIRO_KEY = "ksk_made_up"
const login = { type: "login" }
const key = { type: "key", key: KEY }
const env = { type: "env", name: "KIRO_API_KEY" }
const stored = { type: "credential", id: "one", label: "Kiro" }

/** A host with one connection; `value` is what it resolves to, or a function that decides. */
function host(connection: unknown, value?: unknown) {
  const active = vi.fn(async () => connection)
  const resolve = vi.fn(async () => (typeof value === "function" ? value() : value))
  return { active, resolve, context: { integration: { connection: { active, resolve } } } as unknown as Plugin.Context }
}

const { value: realPlatform } = Object.getOwnPropertyDescriptor(process, "platform")!

beforeEach(() => vi.stubEnv("KIRO_API_KEY", undefined))
afterEach(() => {
  Object.defineProperty(process, "platform", { value: realPlatform })
  vi.unstubAllEnvs()
})

test.each([
  ["the variable", env, { type: "key", key: KEY }, key],
  ["a stored key", { ...stored, method: "key" }, { type: "key", key: ` ${KEY}\n` }, key],
  ["a stored key on a host without the method", stored, { type: "key", key: KEY }, key],
  ["a login on a host without the method", stored, { type: "oauth", access: "kiro-cli" }, login],
  ["a connection without any type", { integrationID: "kiro" }, undefined, login],
])("%s decides the account", async (_name, connection, value, account) => {
  const { context } = host(connection, value)
  expect(await connectedAccount(context, connection)).toEqual(account)
})

test("a login the host names needs no resolved value", async () => {
  const { context, resolve } = host({ ...stored, method: "oauth" })
  expect(await connectedAccount(context, { ...stored, method: "oauth" })).toEqual(login)
  expect(resolve).not.toHaveBeenCalled()
})

test("a host that cannot resolve connections has logins only, except for named keys", async () => {
  const context = { integration: { connection: {} } } as unknown as Plugin.Context
  expect(await connectedAccount(context, stored)).toEqual(login)
  for (const connection of [env, { ...stored, method: "key" }]) {
    await expect(connectedAccount(context, connection)).rejects.toThrow(STARTUP_CHECK_FAILED)
  }
})

test.each([
  ["blank variable", env, { type: "key", key: " \t" }],
  ["blank stored key", { ...stored, method: "key" }, { type: "key", key: "" }],
  ["missing variable", env, undefined],
  ["removed credential", stored, undefined],
  ["failing host", stored, () => { throw new Error(`cannot decrypt ${KEY}`) }],
])("a %s is refused, not taken for a login", async (_name, connection, value) => {
  const error = await connectedAccount(host(connection, value).context, connection).catch((error: unknown) => error)
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message.startsWith(STARTUP_CHECK_FAILED)).toBe(true)
  expect((error as Error).message).not.toContain(KEY)
  expect((error as Error).cause).toBeUndefined()
})

const failing = () => { throw new Error("database is locked") }

test.each<[string, unknown, unknown, object | string]>([
  ["a login", { ...stored, method: "oauth" }, undefined, login],
  ["a login on a host without the method", stored, { type: "oauth", access: "kiro-cli" }, login],
  ["nothing", undefined, undefined, login],
  ["another key", env, { type: "key", key: KEY }, ACCOUNT_CHANGED],
  ["a key that reads like the marker", { ...stored, method: "key" }, { type: "key", key: "kiro-cli" }, { type: "key", key: "kiro-cli" }],
])("the login's marker is compared with the connection: %s", async (_name, connection, value, expected) => {
  const { context } = host(connection, value)
  const result = await requestedAccount(context, "kiro-cli").catch((error: Error) => error.message)
  expect(result).toEqual(expected)
})

test("the login's marker counts when the connection cannot be read, and no value needs no read", async () => {
  const { context, active } = host(stored)
  expect(await requestedAccount(context, undefined)).toEqual(login)
  expect(active).not.toHaveBeenCalled()
  active.mockImplementation(failing)
  expect(await requestedAccount(context, "kiro-cli")).toEqual(login)
  await expect(requestedAccount(context, KIRO_KEY)).rejects.toThrow("database is locked")
})

test.each<[string, unknown, "active" | "resolve", object | string]>([
  ["old-token", stored, "active", login],
  ["old-token", stored, "resolve", login],
  ["old-token", { ...stored, method: "oauth" }, "resolve", login],
  ["old-token", { ...stored, method: "key" }, "resolve", ACCOUNT_CHANGED],
  ["old-token", env, "resolve", ACCOUNT_CHANGED],
  [KIRO_KEY, stored, "active", ACCOUNT_CHANGED],
  [KIRO_KEY, stored, "resolve", ACCOUNT_CHANGED],
])("without an answer the value %s is judged by itself and by what is known of the connection (%j, %s)", async (value, connection, step, expected) => {
  vi.useFakeTimers()
  try {
    const { context, active, resolve } = host(connection)
    ;(step === "active" ? active : resolve).mockImplementation(() => new Promise<never>(() => {}))
    let result: unknown
    void requestedAccount(context, value).then((account) => { result = account }, (error: Error) => { result = error.message })
    await vi.advanceTimersByTimeAsync(1_999)
    expect(result).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(result).toEqual(expected)
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})

test.each<[string, unknown, unknown, string | undefined]>([
  ["a login", { ...stored, method: "oauth" }, undefined, undefined],
  ["another login", { ...stored, id: "two" }, { type: "oauth", access: "old-token" }, undefined],
  ["nothing", undefined, undefined, undefined],
  ["a login the host cannot read", stored, failing, undefined],
  ["a key", stored, { type: "key", key: KEY }, ACCOUNT_CHANGED],
  ["the variable", env, { type: "key", key: KEY }, ACCOUNT_CHANGED],
  ["a blank variable", env, { type: "key", key: " " }, STARTUP_CHECK_FAILED],
  ["a key the host cannot read", { ...stored, method: "key" }, failing, STARTUP_CHECK_FAILED],
])("a login may send while the connection is %s", async (_name, connection, value, refusal) => {
  const sending = verifyAccount(host(connection, value).context, login as never)
  if (refusal) await expect(sending).rejects.toThrow(refusal)
  else await sending
})

test("a failing connection read stops a key, not a login", async () => {
  const { context, active } = host(stored)
  active.mockImplementation(failing)
  await verifyAccount(context, login as never)
  await expect(verifyAccount(context, key as never)).rejects.toThrow("database is locked")
})

test("the hooks' key counts only while it is the connected one", async () => {
  const value = { type: "key", key: KEY }
  expect(await requestedAccount(host(env, value).context, `${KEY}\n`)).toEqual(key)
  await expect(requestedAccount(host(env, value).context, "made-up-key-b")).rejects.toThrow(ACCOUNT_CHANGED)
  await expect(requestedAccount(host({ ...stored, method: "oauth" }).context, KEY)).rejects.toThrow(ACCOUNT_CHANGED)
  await expect(requestedAccount(host(env, { type: "key", key: " " }).context, " ")).rejects.toThrow(STARTUP_CHECK_FAILED)
})

test.each([
  ["on a host that names the kind", { ...stored, method: "oauth" }],
  ["on a host that does not", stored],
])("a login imported from OpenCode 1 keeps its old token as the hooks' value and stays the login %s", async (_name, connection) => {
  const { context } = host(connection, { type: "oauth", access: "old-token", refresh: "", expires: 0 })
  expect(await requestedAccount(context, "old-token")).toEqual(login)
  const error = await requestedAccount(context, "another-token").catch((error: unknown) => error) as Error
  expect(error.message).toBe(ACCOUNT_CHANGED)
  expect(error.cause).toBeUndefined()
})

test("a variable with another name is refused for good before its value is read", async () => {
  const { context, resolve } = host({ type: "env", name: "TEAM_KEY" }, { type: "key", key: KEY })
  for (const read of [connectedAccount(context, { type: "env", name: "TEAM_KEY" }), requestedAccount(context, KEY)]) {
    const { message } = await read.catch((error: unknown) => error) as Error
    expect(message.startsWith(STARTUP_CHECK_FAILED)).toBe(true)
    expect(message).toContain("KIRO_API_KEY")
    expect(message).not.toContain(KEY)
  }
  expect(resolve).not.toHaveBeenCalled()
})

test("with nothing connected only the configured value stays a login; a removed key is refused", async () => {
  const { context } = host(undefined)
  const get = vi.fn(async () => ({ data: { settings: { apiKey: KEY } } }))
  const configured = { ...context, provider: { get } } as unknown as Plugin.Context
  expect(await requestedAccount(configured, KEY)).toEqual(login)
  await expect(requestedAccount(configured, "made-up-key-b")).rejects.toThrow(ACCOUNT_CHANGED)
  await expect(requestedAccount(context, KEY), "the host does not say").rejects.toThrow(ACCOUNT_CHANGED)
})

test("a key replaces a configured variable and keeps the other entries", () => {
  // A system without a private place for the key.
  Object.defineProperty(process, "platform", { value: "win32" })
  expect(accountEnv(key as never, undefined)).toEqual({ KIRO_API_KEY: KEY })
  expect(accountEnv(key as never, { HOME: "/kiro", KIRO_API_KEY: "other" })).toEqual({ HOME: "/kiro", KIRO_API_KEY: KEY })
})

test.each<[string, Record<string, string>]>([
  ["win32", { HOME: "/kiro", KIRO_API_KEY: "" }],
  ["linux", { HOME: "/kiro", Kiro_Api_Key: "other" }],
])("another spelling of the variable in the configured env counts as it does on %s", (platform, emptied) => {
  Object.defineProperty(process, "platform", { value: platform })
  const configured = { HOME: "/kiro", Kiro_Api_Key: "other" }
  expect(accountEnv(login as never, configured) ?? configured).toEqual(emptied)
  if (platform !== "win32") return
  expect(accountEnv(key as never, configured)).toEqual({ HOME: "/kiro", KIRO_API_KEY: KEY })
})

test("a login empties the variable only where it is set", () => {
  const of = (configured?: unknown) => accountEnv(login as never, configured)
  expect(of()).toBeUndefined()
  expect(of({ HOME: "/kiro" })).toBeUndefined()
  expect(of({ HOME: "/kiro", KIRO_API_KEY: KEY })).toEqual({ HOME: "/kiro", KIRO_API_KEY: "" })
  vi.stubEnv("KIRO_API_KEY", "")
  expect(of()).toBeUndefined()
  vi.stubEnv("KIRO_API_KEY", KEY)
  expect(of()).toEqual({ KIRO_API_KEY: "" })
  expect(of({ HOME: "/kiro" })).toEqual({ HOME: "/kiro", KIRO_API_KEY: "" })
})

test("a host that does not answer has no configured environment", async () => {
  const get = vi.fn(async () => ({ data: { settings: { env: { HOME: "/kiro" } } } }))
  expect(await configuredEnv({ provider: { get } } as unknown as Plugin.Context)).toEqual({ HOME: "/kiro" })
  expect(get).toHaveBeenCalledExactlyOnceWith({ providerID: "kiro" })
  expect(await configuredEnv({ provider: {} } as unknown as Plugin.Context)).toBeUndefined()
  get.mockRejectedValue(new Error("Provider not found: kiro"))
  expect(await configuredEnv({ provider: { get } } as unknown as Plugin.Context)).toBeUndefined()
})
