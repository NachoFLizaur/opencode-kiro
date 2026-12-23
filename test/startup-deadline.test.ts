import { afterEach, expect, test, vi } from "vitest"
import { createStartupQueue } from "../src/server/startup"

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

test("readiness after the admission deadline cannot beat a delayed timer callback", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  const clock = vi.spyOn(performance, "now").mockReturnValue(0)
  const send = vi.fn(async (_options: { prompt: unknown[] }) => ({ text: "sent" }))
  const queue = createStartupQueue()
  try {
    const result = queue.wrap({ doGenerate: send }, "model-a").doGenerate({ prompt: [] })
    const outcome = result.then((value) => ({ value }), (error: Error) => ({ error: error.message }))
    clock.mockReturnValue(60_000)
    queue.update({ kind: "ready", models: [{ modelId: "model-a" }] })
    expect(await outcome).toMatchObject({ error: "Kiro did not become ready within 60 seconds; this message was not sent. Check Kiro sign-in and engine availability, then retry." })
    expect(send).not.toHaveBeenCalled()
  } finally { queue.dispose() }
})
