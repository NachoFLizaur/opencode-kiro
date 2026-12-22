import type { Plugin } from "@opencode/plugin"
import { createKiroAcp, type KiroACPProvider } from "kiro-acp-ai-provider"
import { beforeEach, expect, test, vi } from "vitest"
import { createAisdkResources, registerAisdkHook } from "../src/server/aisdk"
import { flush } from "./helpers/server-harness"

const shutdowns: Array<{ resolve(): void; reject(error: unknown): void }> = []

vi.mock("kiro-acp-ai-provider", () => ({ createKiroAcp: vi.fn() }))

beforeEach(() => {
  shutdowns.length = 0
  vi.mocked(createKiroAcp).mockReset().mockImplementation(() => ({
    shutdown: vi.fn(() => new Promise<void>((resolve, reject) => { shutdowns.push({ resolve, reject }) })),
  }) as unknown as KiroACPProvider)
})

test("all providers shut down together, once each, and every failure is reported", async () => {
  const hooks = new Map<string, (event: object) => Promise<void>>()
  const hook = async (name: string, callback: (event: object) => Promise<void>) => {
    hooks.set(name, callback)
    return { dispose: async () => {} }
  }
  const options = { agent: "opencode", discover: false, mcpTimeout: 45 }
  const cleanup = await registerAisdkHook({ aisdk: { hook } } as unknown as Plugin.Context, createAisdkResources(), options)
  for (const cwd of ["/one", "/two", "/three"]) {
    await hooks.get("sdk")!({ model: {}, package: "kiro-acp-ai-provider", options: { cwd } })
  }
  let errors: unknown[] | undefined
  const outcome = cleanup().catch((error: AggregateError) => { errors = error.errors })
  await flush()
  expect(shutdowns).toHaveLength(3)
  const [first, third] = [new Error("first"), new Error("third")]
  shutdowns[2]!.reject(third)
  shutdowns[0]!.reject(first)
  await flush()
  expect(errors).toBeUndefined()
  shutdowns[1]!.resolve()
  await outcome
  expect(errors).toEqual([first, third])
  await cleanup()
  expect(shutdowns).toHaveLength(3)
})
