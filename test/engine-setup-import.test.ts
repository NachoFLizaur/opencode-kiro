import { expect, test, vi } from "vitest"
import { setupServer } from "./helpers/server-harness"

vi.mock("kiro-acp-ai-provider", () => { throw new Error("SDK could not load") })

test("an unavailable SDK during capability detection leaves auth and setup available", async () => {
  const server = await setupServer({ discover: false })
  expect(server.raw.integration.transform).toHaveBeenCalledOnce()
  expect(server.raw.provider.transform).toHaveBeenCalledOnce()
  expect(server.raw.aisdk.hook).toHaveBeenCalledTimes(2)
  await server.cleanup()
})
