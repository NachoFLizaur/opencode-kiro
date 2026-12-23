import { expect, test, vi } from "vitest"
import { setupServer } from "./helpers/server-harness"

const load = vi.hoisted(() => vi.fn(() => { throw new Error("SDK could not load") }))
vi.mock("kiro-acp-ai-provider", load)

test("setup registers auth and the provider without loading the SDK", async () => {
  const server = await setupServer({ discover: false })
  expect(server.raw.integration.transform).toHaveBeenCalledOnce()
  expect(server.raw.provider.transform).toHaveBeenCalledOnce()
  expect(server.raw.aisdk.hook).toHaveBeenCalledTimes(2)
  expect(load).not.toHaveBeenCalled()
  await server.cleanup()
})

test("an unavailable SDK leaves setup working when discovery needs it", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
  const log = vi.spyOn(console, "error").mockImplementation(() => {})
  const server = await setupServer()
  await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining("model discovery failed")))
  expect(server.raw.aisdk.hook).toHaveBeenCalledTimes(2)
  await server.cleanup()
})
