import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { accountEnv } from "../src/server/account"
import { createRetryGuard, type RetryInput } from "../src/server/retry"
import { PRIVATE_DIRECTORY } from "../src/server/startup"

const KEY = "made-up-key-a"
const { value: realPlatform } = Object.getOwnPropertyDescriptor(process, "platform")!
// Windows never uses the directory, and has no modes, owners or freely created links to test it with.
const posix = test.skipIf(realPlatform === "win32")
const on = (value: string) => Object.defineProperty(process, "platform", { value })
const keyEnv = (configured?: Record<string, string>) => accountEnv({ type: "key", key: KEY }, configured)!

let root: string
let home: string
let directory: string

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "kiro-key-")))
  home = join(root, "home")
  directory = join(home, ".local/share/opencode-kiro/api-key-home")
  mkdirSync(home)
  vi.stubEnv("HOME", home)
  for (const name of ["KIRO_API_KEY", "KIRO_HOME", "KIRO_RUNTIME_DIR", "XDG_DATA_HOME"]) vi.stubEnv(name, undefined)
})
afterEach(() => {
  on(realPlatform)
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
})

posix("on macOS a key gets a home of its own; Kiro's settings, sessions and runtime stay the user's", () => {
  on("darwin")
  expect(keyEnv()).toStrictEqual({
    HOME: directory, KIRO_HOME: join(home, ".kiro"),
    KIRO_RUNTIME_DIR: join(home, "Library/Application Support/kiro-cli/runtime"), KIRO_API_KEY: KEY,
  })
})

posix("on Linux only the data directory changes", () => {
  on("linux")
  expect(keyEnv()).toStrictEqual({
    XDG_DATA_HOME: directory, KIRO_RUNTIME_DIR: join(home, ".local/share/kiro-cli/runtime"), KIRO_API_KEY: KEY,
  })
  vi.stubEnv("XDG_DATA_HOME", join(root, "data"))
  expect(keyEnv()).toStrictEqual({
    XDG_DATA_HOME: join(root, "data/opencode-kiro/api-key-home"),
    KIRO_RUNTIME_DIR: join(root, "data/kiro-cli/runtime"), KIRO_API_KEY: KEY,
  })
})

test.each(["win32", "freebsd"])("on %s a key gets only itself and no directory", (platform) => {
  on(platform)
  expect(keyEnv({ HOME: "/kiro" })).toStrictEqual({ HOME: "/kiro", KIRO_API_KEY: KEY })
  expect(readdirSync(home)).toEqual([])
})

posix.each(["server", "configured env"])("the user's own directories in the %s are kept", (where) => {
  const own = { KIRO_HOME: join(root, "profile"), KIRO_RUNTIME_DIR: join(root, "runtime") }
  if (where === "server") for (const [name, value] of Object.entries(own)) vi.stubEnv(name, value)
  const configured = where === "server" ? undefined : own
  on("darwin")
  expect(keyEnv(configured)).toStrictEqual({ HOME: directory, ...own, KIRO_API_KEY: KEY })
  on("linux")
  expect(keyEnv(configured)).toMatchObject({ XDG_DATA_HOME: directory, KIRO_RUNTIME_DIR: own.KIRO_RUNTIME_DIR })
  expect(keyEnv(configured).KIRO_HOME, "changed only if it was configured").toBe(configured?.KIRO_HOME)
})

posix("a value Kiro ignores counts as not set, or its fallback would be the private home", () => {
  on("darwin")
  for (const value of ["", "profile", "~/.kiro-work", "/", home, `${home}/`, root, `${home}/x/..`]) {
    expect(keyEnv({ KIRO_HOME: value }).KIRO_HOME, value).toBe(join(home, ".kiro"))
  }
  expect(keyEnv({ KIRO_RUNTIME_DIR: "runtime" }).KIRO_RUNTIME_DIR).toBe(join(home, "Library/Application Support/kiro-cli/runtime"))
  on("linux")
  expect(keyEnv({ XDG_DATA_HOME: "data" }).KIRO_RUNTIME_DIR).toBe(join(home, ".local/share/kiro-cli/runtime"))
})

posix("a configured home or data directory is the user's real one, but the private directory stays the server's", () => {
  const configured = { HOME: join(root, "other"), XDG_DATA_HOME: join(root, "other-data"), LEVEL: "debug" }
  on("darwin")
  expect(keyEnv(configured)).toStrictEqual({
    ...configured, HOME: directory, KIRO_HOME: join(root, "other/.kiro"),
    KIRO_RUNTIME_DIR: join(root, "other/Library/Application Support/kiro-cli/runtime"), KIRO_API_KEY: KEY,
  })
  on("linux")
  expect(keyEnv(configured)).toStrictEqual({
    ...configured, XDG_DATA_HOME: directory, KIRO_RUNTIME_DIR: join(root, "other-data/kiro-cli/runtime"), KIRO_API_KEY: KEY,
  })
})

posix("the directory is private, reused with its content, and holds nothing from the plugin", () => {
  on("darwin")
  keyEnv()
  expect(statSync(directory).mode & 0o777).toBe(0o700)
  expect(statSync(dirname(directory)).mode & 0o777).toBe(0o700)
  expect(readdirSync(directory)).toEqual([])
  writeFileSync(join(directory, "data"), "Kiro's")
  chmodSync(directory, 0o755)
  expect(accountEnv({ type: "key", key: "made-up-key-b" }, undefined)!.HOME).toBe(directory)
  expect(statSync(directory).mode & 0o777, "tightened").toBe(0o700)
  expect(readdirSync(directory)).toEqual(["data"])
  expect(readFileSync(join(directory, "data"), "utf8")).toBe("Kiro's")
})

posix.each<[string, () => void, RegExp]>([
  ["a link", () => { mkdirSync(join(root, "target")); symlinkSync(join(root, "target"), directory) }, /not a directory/],
  ["a link to nothing", () => symlinkSync(join(root, "missing"), directory), /api-key-home/],
  ["a file", () => writeFileSync(directory, ""), /api-key-home/],
  ["another user's directory", () => {
    mkdirSync(directory)
    vi.spyOn(process, "getuid").mockReturnValue(statSync(root).uid + 1)
  }, /another user/],
  ["a directory inside KIRO_HOME", () => vi.stubEnv("KIRO_HOME", join(home, ".local")), /inside KIRO_HOME/],
  ["a directory inside a linked KIRO_HOME", () => {
    symlinkSync(join(home, ".local"), join(root, "profile"))
    vi.stubEnv("KIRO_HOME", join(root, "profile"))
  }, /inside KIRO_HOME/],
  ["a place that cannot be created", () => vi.stubEnv("XDG_DATA_HOME", "/dev/null"), /\/dev\/null/],
])("%s is refused for good, without the key", async (_name, arrange, reason) => {
  mkdirSync(dirname(directory), { recursive: true })
  arrange()
  for (const platform of ["darwin", "linux"]) {
    on(platform)
    let message = ""
    try { keyEnv() } catch (error) { message = (error as Error).message }
    expect(message.startsWith(PRIVATE_DIRECTORY)).toBe(true)
    expect(message).toMatch(reason)
    expect(message).not.toContain(KEY)
    const input: RetryInput = { error: { type: "unknown", message }, decision: { retry: true, delay: 100 } }
    await createRetryGuard({ loadMatcher: async () => () => false }).decide(input)
    expect(input.decision).toEqual({ retry: false })
  }
})

posix.each(["", "home"])("a home that is not absolute (%j) is refused before anything is created", (value) => {
  vi.stubEnv("HOME", value)
  for (const platform of ["darwin", "linux"]) {
    on(platform)
    for (const data of [undefined, join(root, "data")]) {
      vi.stubEnv("XDG_DATA_HOME", data)
      expect(() => keyEnv()).toThrow(PRIVATE_DIRECTORY)
    }
  }
  expect(existsSync(join(root, "data"))).toBe(false)
})

test.each(["darwin", "linux"])("a login on %s gets no directory and no new variable", (platform) => {
  on(platform)
  expect(accountEnv({ type: "login" }, undefined)).toBeUndefined()
  expect(accountEnv({ type: "login" }, { HOME: "/kiro" })).toBeUndefined()
  vi.stubEnv("KIRO_API_KEY", KEY)
  expect(accountEnv({ type: "login" }, { HOME: "/kiro" })).toStrictEqual({ HOME: "/kiro", KIRO_API_KEY: "" })
  expect(existsSync(join(home, ".local"))).toBe(false)
})
