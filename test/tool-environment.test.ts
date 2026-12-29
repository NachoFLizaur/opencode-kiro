import type { Plugin } from "@opencode/plugin"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { registerToolEnvironment } from "../src/server/tool-environment"
import { setupServer } from "./helpers/server-harness"

vi.mock("kiro-acp-ai-provider", () => ({ createKiroAcp: vi.fn(), listModels: vi.fn(async () => []), verifyAuthAsync: vi.fn() }))

const KEY = "made-up-key-a"
const command = ["node", "server.mjs"]
const servers = {
  plain: { type: "local", command },
  other: { type: "local", command, environment: { LEVEL: "debug" } },
  own: { type: "local", command, environment: { KIRO_API_KEY: "made-up-key-b" } },
  remote: { type: "remote", url: "https://mcp.example.com", headers: { "X-Team": "a" } },
}

beforeEach(() => vi.stubEnv("KIRO_API_KEY", undefined))
afterEach(() => vi.unstubAllEnvs())

const setup = () => setupServer({ discover: false })

function onPlatform(platform: NodeJS.Platform) {
  const { value } = Object.getOwnPropertyDescriptor(process, "platform")!
  Object.defineProperty(process, "platform", { value: platform })
  return () => Object.defineProperty(process, "platform", { value })
}

test.each([KEY, undefined])("shell commands lose the variable and nothing else (server has %s)", async (variable) => {
  vi.stubEnv("KIRO_API_KEY", variable)
  const server = await setup()
  expect(await server.shellEnv({ KIRO_API_KEY: "made-up-client-key", PATH: "/bin", KIRO_API_KEYS: "kept" }))
    .toStrictEqual({ PATH: "/bin", KIRO_API_KEYS: "kept" })
  expect(await server.shellEnv({ PATH: "/bin" })).toStrictEqual({ PATH: "/bin" })
})

test.each<[NodeJS.Platform, object]>([
  ["win32", { Path: "/bin" }],
  ["linux", { Path: "/bin", Kiro_Api_Key: KEY }],
])("the spelling of the variable counts as it does on %s", async (platform, env) => {
  const server = await setup()
  const restore = onPlatform(platform)
  try {
    expect(await server.shellEnv({ Path: "/bin", Kiro_Api_Key: KEY })).toStrictEqual(env)
  } finally {
    restore()
  }
})

test("local MCP servers get an empty variable unless the user set one; remote ones stay as they are", async () => {
  vi.stubEnv("KIRO_API_KEY", KEY)
  const server = await setup()
  expect(server.mcpServers(servers)).toStrictEqual({
    ...servers,
    plain: { ...servers.plain, environment: { KIRO_API_KEY: "" } },
    other: { ...servers.other, environment: { KIRO_API_KEY: "", LEVEL: "debug" } },
  })
})

test.each<[NodeJS.Platform, object]>([
  ["win32", { Kiro_Api_Key: "made-up-key-b" }],
  ["linux", { KIRO_API_KEY: "", Kiro_Api_Key: "made-up-key-b" }],
])("the user's spelling of the variable for an MCP server counts as it does on %s", async (platform, environment) => {
  vi.stubEnv("KIRO_API_KEY", KEY)
  const server = await setup()
  const restore = onPlatform(platform)
  try {
    const own = { type: "local", command, environment: { Kiro_Api_Key: "made-up-key-b" } }
    expect(server.mcpServers({ own })).toStrictEqual({ own: { ...own, environment } })
  } finally {
    restore()
  }
})

test("the MCP change is registered before the plugin's other parts", async () => {
  vi.stubEnv("KIRO_API_KEY", KEY)
  const { raw } = await setup()
  const [registered] = raw.mcp.transform.mock.invocationCallOrder
  for (const later of [raw.integration.transform, raw.integration.list, raw.provider.transform]) {
    expect(registered).toBeLessThan(later.mock.invocationCallOrder[0]!)
  }
})

test.each([undefined, ""])("a server without the variable leaves MCP servers alone (%j)", async (variable) => {
  vi.stubEnv("KIRO_API_KEY", variable)
  const server = await setup()
  expect(server.raw.mcp.transform).not.toHaveBeenCalled()
  expect(server.mcpServers(servers)).toStrictEqual(servers)
})

test("cleanup removes the shell hook and leaves the MCP change to the host", async () => {
  vi.stubEnv("KIRO_API_KEY", KEY)
  const shell = { dispose: vi.fn(async () => {}) }
  const mcp = { dispose: vi.fn(async () => {}) }
  const dispose = await registerToolEnvironment({
    shell: { hook: async () => shell }, mcp: { transform: async () => mcp },
  } as unknown as Plugin.Context)
  await dispose()
  expect(shell.dispose).toHaveBeenCalledOnce()
  expect(mcp.dispose).not.toHaveBeenCalled()
})

test.each([{}, { shell: {}, mcp: {} }])("a host without these interfaces loads normally: %j", async (context) => {
  vi.stubEnv("KIRO_API_KEY", KEY)
  const log = vi.spyOn(console, "error").mockImplementation(() => {})
  const dispose = await registerToolEnvironment(context as unknown as Plugin.Context)
  await expect(dispose()).resolves.toBeUndefined()
  expect(log).not.toHaveBeenCalled()
})

test("a failing registration is reported without the key and keeps the other one", async () => {
  vi.stubEnv("KIRO_API_KEY", KEY)
  const log = vi.spyOn(console, "error").mockImplementation(() => {})
  const transform = vi.fn(async () => ({ dispose: async () => {} }))
  const dispose = await registerToolEnvironment({
    shell: { hook: () => { throw new Error(`refused ${KEY}`) } }, mcp: { transform },
  } as unknown as Plugin.Context)
  expect(transform).toHaveBeenCalledOnce()
  transform.mockRejectedValueOnce(new Error(`refused ${KEY}`))
  await registerToolEnvironment({ mcp: { transform } } as unknown as Plugin.Context)
  expect(log.mock.calls).toEqual([
    ["[opencode-kiro] KIRO_API_KEY could not be hidden from shell commands"],
    ["[opencode-kiro] KIRO_API_KEY could not be hidden from MCP servers"],
  ])
  await expect(dispose()).resolves.toBeUndefined()
})
