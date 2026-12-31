import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createKiroAcp, listModels, verifyAuthAsync, type KiroACPProvider } from "kiro-acp-ai-provider"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { createAisdkResources } from "../src/server/aisdk"
import { createChatDeletion } from "../src/server/chat-deletion"
import { flush, setupServer } from "./helpers/server-harness"

vi.mock("kiro-acp-ai-provider", () => ({ createKiroAcp: vi.fn(), listModels: vi.fn(), verifyAuthAsync: vi.fn() }))

const never = () => new Promise<never>(() => {})
const deleted = (sessionID: string) => ({ type: "session.deleted", data: { sessionID } })

let data: string
/** What the simulated SDK was asked to do, as `cwd action session`; providers without a `cwd` are "unused". */
let calls: string[]
let remove: (cwd?: string) => unknown
let supported: boolean
let shutdown: ReturnType<typeof vi.fn>
/** The end of a slow process. */
let exited: Promise<void>
let exit: () => void
let log: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  data = mkdtempSync(join(tmpdir(), "kiro-delete-"))
  vi.stubEnv("XDG_DATA_HOME", data)
  vi.stubEnv("PATH", data)
  vi.stubEnv("KIRO_API_KEY", undefined)
  log = vi.spyOn(console, "error").mockImplementation(() => {})
  calls = []
  remove = async () => true
  supported = true
  shutdown = vi.fn(async () => {})
  exited = new Promise((resolve) => { exit = resolve })
  vi.mocked(verifyAuthAsync).mockReset().mockResolvedValue({ installed: true, authenticated: true })
  vi.mocked(listModels).mockReset().mockResolvedValue([])
  vi.mocked(createKiroAcp).mockReset().mockImplementation((settings) => ({
    cancelTurn: ({ sessionId }: { sessionId: string }) => { calls.push(`${settings?.cwd} cancel ${sessionId}`) },
    ...(supported && { deleteConversation: ({ sessionId }: { sessionId: string }) => {
      calls.push(`${settings?.cwd ?? "unused"} delete ${sessionId}`)
      return remove(settings?.cwd)
    } }),
    shutdown,
  }) as unknown as KiroACPProvider)
})

afterEach(() => {
  // Before the harness cleans up its servers.
  exit()
  vi.unstubAllEnvs()
  rmSync(data, { recursive: true, force: true, maxRetries: 3 })
})

/** A location in which Kiro was already used in these directories. */
async function setup(...directories: string[]) {
  let key = ""
  const server = await setupServer({ discover: false }, "/project", undefined, () => ({ type: "credential", id: key || "login" }), {
    resolve: async () => key ? { type: "key", key } : { type: "oauth", access: "kiro-cli" },
  })
  for (const cwd of directories) await server.sdk({ cwd })
  return {
    server,
    async send(...events: object[]) {
      for (const event of events) server.push(event)
      await flush()
    },
    async connectKey() {
      key = "made-up-key"
      server.credentialChanged()
      await flush()
    },
  }
}

test("a deleted chat and its subagents are deleted by their exact ids, in order", async () => {
  const { send } = await setup("/project")
  await send(deleted("ses_parent"), deleted("ses_child"))
  expect(calls).toEqual(["/project delete ses_parent", "/project delete ses_child"])
  expect(createKiroAcp).toHaveBeenCalledOnce()
  expect(shutdown).not.toHaveBeenCalled()
  expect(log).not.toHaveBeenCalled()
})

test.each([
  "session.archived", "session.unarchived", "session.moved", "session.forked", "session.created", "session.updated",
  "session.execution.succeeded", "session.execution.failed", "message.removed",
])("%s deletes nothing", async (type) => {
  for (const { send } of [await setup("/project"), await setup()]) await send({ type, data: { sessionID: "ses_a" } })
  expect(calls).toEqual([])
  expect(createKiroAcp).toHaveBeenCalledOnce()
})

test("the running turn is cancelled before its chat is deleted", async () => {
  const { send } = await setup("/project")
  await send({ type: "session.execution.interrupted", created: 1, data: { sessionID: "ses_a", reason: "user" } }, deleted("ses_a"))
  expect(calls).toEqual(["/project cancel ses_a", "/project delete ses_a"])
})

test("several providers are asked one after the other", async () => {
  const done: Array<() => void> = []
  remove = () => new Promise<void>((resolve) => { done.push(resolve) })
  const { send } = await setup("/one", "/two")
  await send(deleted("ses_a"))
  expect(calls).toEqual(["/one delete ses_a"])
  done[0]!()
  await flush()
  expect(calls).toEqual(["/one delete ses_a", "/two delete ses_a"])
})

test("without a provider an unused one records the deletion", async () => {
  const { send, server } = await setup()
  await send(deleted("ses_a"))
  expect(createKiroAcp).toHaveBeenCalledExactlyOnceWith()
  expect(calls).toEqual(["unused delete ses_a"])
  await server.sdk({ cwd: "/project" })
  expect(createKiroAcp, "the first message gets its own provider").toHaveBeenCalledTimes(2)
  await server.cleanup()
  expect(shutdown, "only the provider that got a message").toHaveBeenCalledOnce()
})

test("a provider replaced by another account is not used", async () => {
  shutdown.mockReturnValue(exited)
  const { send, connectKey } = await setup("/former")
  await connectKey()
  expect(shutdown).toHaveBeenCalledOnce()
  await send(deleted("ses_a"))
  expect(calls).toEqual(["unused delete ses_a"])
})

test("a provider replaced during a deletion is not asked any more", async () => {
  let done!: () => void
  remove = () => new Promise<void>((resolve) => { done = resolve })
  shutdown.mockReturnValue(exited)
  const { send, connectKey } = await setup("/one", "/two")
  await send(deleted("ses_a"))
  await connectKey()
  done()
  await flush()
  expect(calls).toEqual(["/one delete ses_a"])
})

test("an SDK that cannot delete is left alone", async () => {
  supported = false
  for (const { send } of [await setup("/project"), await setup()]) await send(deleted("ses_a"))
  expect(calls).toEqual([])
  expect(log).not.toHaveBeenCalled()
})

test.each<[string, () => unknown]>([
  ["rejects", async () => { throw new Error("disk full") }],
  ["throws", () => { throw new Error("disk full") }],
])("an SDK that %s is logged and the rest goes on", async (_name, fail) => {
  remove = (cwd) => cwd === "/one" ? fail() : true
  const { send, server } = await setup("/one", "/two")
  await send(deleted("ses_a"), deleted("ses_b"))
  expect(calls.toSorted()).toEqual(["/one delete ses_a", "/one delete ses_b", "/two delete ses_a", "/two delete ses_b"])
  expect(log).toHaveBeenCalledTimes(2)
  expect(log).toHaveBeenCalledWith(expect.stringMatching(/^\[opencode-kiro\] /), expect.objectContaining({ message: "disk full" }))
  await expect(server.cleanup()).resolves.toBeUndefined()
})

test("sessions that may stay for good are logged once per chat", async () => {
  remove = async () => false
  const { send } = await setup("/one", "/two")
  await send(deleted("ses_a"))
  expect(calls).toEqual(["/one delete ses_a", "/two delete ses_a"])
  expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^\[opencode-kiro\] .*ses_a.*~\/\.kiro\/sessions/))
})

test("a deletion that never ends blocks neither the next event nor cleanup", async () => {
  remove = never
  const { send, server } = await setup("/project")
  await send(deleted("ses_a"), deleted("ses_b"))
  expect(calls).toEqual(["/project delete ses_a", "/project delete ses_b"])
  await expect(server.cleanup()).resolves.toBeUndefined()
})

test("nothing is deleted after cleanup", async () => {
  let done!: () => void
  remove = () => new Promise<void>((resolve) => { done = resolve })
  const { send, server } = await setup("/one", "/two")
  await send(deleted("ses_a"))
  await server.cleanup()
  done()
  await send(deleted("ses_b"))
  expect(calls).toEqual(["/one delete ses_a"])
  expect(createKiroAcp).toHaveBeenCalledTimes(2)
})

test("nothing is recorded once cleanup has begun", async () => {
  const resources = createAisdkResources()
  createChatDeletion(resources)("ses_a")
  resources.closed = true
  await flush()
  expect(calls).toEqual([])
  expect(log).not.toHaveBeenCalled()
})
