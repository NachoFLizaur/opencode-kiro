import type { KiroACPProvider } from "kiro-acp-ai-provider"
import { createKiroAcp, listModels } from "kiro-acp-ai-provider"
import { beforeEach, expect, test, vi } from "vitest"
import { flush, providerEditor, setupServer } from "./helpers/server-harness"

vi.mock("kiro-acp-ai-provider", () => ({ createKiroAcp: vi.fn(), listModels: vi.fn() }))

const models = vi.mocked(listModels)

beforeEach(() => {
  vi.mocked(createKiroAcp).mockReset().mockImplementation(
    () => ({ shutdown: vi.fn(async () => {}) }) as unknown as KiroACPProvider,
  )
  models.mockReset().mockResolvedValue([{ modelId: "model-a", name: "Model A", runtimeEfforts: [] }])
})

test.each(["v2", "v3"])("uses engine %s at setup and after credential changes", async (engine) => {
  const server = await setupServer({ engine })
  expect(models).toHaveBeenCalledExactlyOnceWith({ cwd: server.directory, engine })

  server.credentialChanged()
  await flush()

  expect(models).toHaveBeenCalledTimes(2)
  expect(models).toHaveBeenNthCalledWith(2, { cwd: server.directory, engine })
})

test.each([undefined, "invalid", null])("does not forward an absent or invalid engine %j", async (engine) => {
  const server = await setupServer({ engine })
  expect(models).toHaveBeenCalledExactlyOnceWith({ cwd: server.directory })
})

test("keeps discovery snapshots separate for engines at the same location", async () => {
  models.mockResolvedValueOnce([{ modelId: "v2-model", name: "V2 Model", runtimeEfforts: [] }])
    .mockResolvedValueOnce([{ modelId: "v3-model", name: "V3 Model", runtimeEfforts: [] }])
  const v2 = await setupServer({ engine: "v2" })
  const v3 = await setupServer({ engine: "v3" }, v2.directory)
  const provider2 = providerEditor()
  const provider3 = providerEditor()
  v2.transform(provider2.editor)
  v3.transform(provider3.editor)

  expect(models).toHaveBeenNthCalledWith(1, { cwd: v2.directory, engine: "v2" })
  expect(models).toHaveBeenNthCalledWith(2, { cwd: v2.directory, engine: "v3" })
  expect([...provider2.records.get("kiro")!.models.keys()]).toEqual(["v2-model"])
  expect([...provider3.records.get("kiro")!.models.keys()]).toEqual(["v3-model"])
})

test("keeps the selected engine when a discovery deadline schedules a retry", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
  vi.spyOn(console, "error").mockImplementation(() => {})
  models.mockImplementationOnce(() => new Promise(() => {}))
    .mockResolvedValueOnce([{ modelId: "recovered", name: "Recovered", runtimeEfforts: [] }])
  const server = await setupServer({ engine: "v3" })

  await vi.advanceTimersByTimeAsync(65_000)
  await flush()

  expect(models).toHaveBeenCalledTimes(2)
  expect(models).toHaveBeenNthCalledWith(1, { cwd: server.directory, engine: "v3" })
  expect(models).toHaveBeenNthCalledWith(2, { cwd: server.directory, engine: "v3" })
  const provider = providerEditor()
  server.transform(provider.editor)
  expect([...provider.records.get("kiro")!.models.keys()]).toEqual(["recovered"])
  expect(server.reload).toHaveBeenCalledTimes(1)
})
