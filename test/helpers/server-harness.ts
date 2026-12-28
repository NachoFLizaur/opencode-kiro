import { statSync } from "node:fs"
import { tmpdir } from "node:os"
import { Model, Provider, type Plugin } from "@opencode/plugin"
import { afterEach, vi } from "vitest"
import serverPlugin from "../../src/server"

type ProviderEditor = Parameters<Parameters<Plugin.Context["provider"]["transform"]>[0]>[0]
type ProviderRecord = NonNullable<ReturnType<ProviderEditor["get"]>>
type MutableProvider = Parameters<Parameters<ProviderEditor["update"]>[1]>[0]
type MutableModel = Parameters<Parameters<ProviderEditor["models"]["update"]>[2]>[0]

export function providerEditor() {
  const records = new Map<string, ProviderRecord>()
  const ensure = (id: string): ProviderRecord => {
    let record = records.get(id)
    if (record === undefined) {
      record = { provider: Provider.Info.empty(Provider.ID.make(id)), models: new Map() }
      records.set(id, record)
    }
    return record
  }
  const editor: ProviderEditor = {
    list: () => [...records.values()],
    get: (id) => records.get(id),
    add({ info, models, sourceConnection }) {
      records.set(info.id, {
        provider: structuredClone(info),
        models: new Map(models.map((model) => [model.id, structuredClone(model)])),
        sourceConnection,
      })
    },
    update(id, update) {
      const record = ensure(id)
      const provider = structuredClone(record.provider) as MutableProvider
      update(provider)
      records.set(id, { ...record, provider: provider as Provider.Info })
    },
    remove: (id) => { records.delete(id) },
    models: {
      set(id, models) {
        records.set(id, { ...ensure(id), models: new Map(models.map((model) => [model.id, model])) })
      },
      update(id, modelID, update) {
        const record = ensure(id)
        const model = structuredClone(
          record.models.get(modelID) ?? Model.Info.default(Provider.ID.make(id), Model.ID.make(modelID)),
        ) as MutableModel
        update(model)
        const models = new Map(record.models)
        models.set(modelID, model as unknown as Model.Info)
        records.set(id, { ...record, models })
      },
      remove(id, modelID) {
        const record = records.get(id)
        if (record === undefined) return
        const models = new Map(record.models)
        models.delete(modelID)
        records.set(id, { ...record, models })
      },
    },
  }
  return { editor, records }
}

function eventStream() {
  const queue: unknown[] = []
  let wake: (() => void) | undefined
  let closed = false
  let failure: unknown
  const iterator = {
    async next(): Promise<IteratorResult<unknown>> {
      while (!closed && queue.length === 0) await new Promise<void>((resolve) => { wake = resolve })
      if (failure !== undefined) throw failure
      return closed ? { done: true, value: undefined } : { done: false, value: queue.shift() }
    },
    async return() {
      closed = true
      wake?.()
      return { done: true as const, value: undefined }
    },
    [Symbol.asyncIterator]() { return this },
  }
  return {
    iterator,
    end(error?: unknown) {
      closed = true
      failure = error
      wake?.()
    },
    push(value: unknown) {
      queue.push(value)
      wake?.()
    },
  }
}

const cleanups: Plugin.Cleanup[] = []

const { value: realPlatform } = Object.getOwnPropertyDescriptor(process, "platform")!

/** Runs the rest of a test as on another system. Windows has no user ids, so the one its files report stands in. */
export function onPlatform(platform: string) {
  Object.defineProperty(process, "platform", { value: platform })
  process.getuid ??= () => statSync(tmpdir()).uid
}

afterEach(async () => {
  Object.defineProperty(process, "platform", { value: realPlatform })
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

export async function flush() {
  for (let i = 0; i < 3; i++) await new Promise<void>((resolve) => setImmediate(resolve))
}

/** What a host knows beyond the active connection; every part is missing on hosts that lack it. */
export interface HostAccount {
  connections?: () => unknown[]
  resolve?: (connection: unknown) => Promise<unknown>
  configuredEnv?: Record<string, string>
  configuredApiKey?: string
}

export async function setupServer(options: Record<string, unknown> = {}, directory = "/project", rpc?: Plugin.Context["rpc"], connection: unknown = { integrationID: "kiro" }, host: HostAccount = {}) {
  const streams: Array<ReturnType<typeof eventStream>> = []
  const sdkHooks = new Map<string, (event: unknown) => unknown>()
  const toolHooks = new Map<string, (event: { id: string; sessionID: string }) => Promise<void>>()
  const sessionHooks = new Map<string, (event: unknown) => unknown>()
  const shellHooks = new Map<string, (event: unknown) => unknown>()
  let mcpTransform: ((editor: unknown) => void) | undefined
  const interrupt = vi.fn(async (_input: { sessionID: string }) => ({ interrupted: true }))
  let transform: ((editor: ProviderEditor) => void) | undefined
  let integration: ((editor: unknown) => void) | undefined
  const dispose = async () => {}
  const credentialChanged = (integrationID = "kiro") => {
    for (const stream of streams) stream.push({ type: "credential.updated", data: { integrationID } })
  }
  const active = vi.fn(async (): Promise<unknown> => typeof connection === "function" ? connection(credentialChanged) : connection)
  const reload = vi.fn(async () => {})
  const raw = {
    options,
    ...(rpc ? { rpc } : {}),
    integration: {
      transform: vi.fn(async (callback: (editor: unknown) => void) => {
        integration = callback
        return { dispose }
      }),
      list: vi.fn(async () => ({
        location: { directory },
        ...(host.connections ? { data: [{ id: "other", connections: [] }, { id: "kiro", connections: host.connections() }] } : {}),
      })),
      connection: { active, ...(host.resolve ? { resolve: vi.fn(host.resolve) } : {}) },
      reload: vi.fn(async () => {}),
    },
    provider: {
      transform: vi.fn(async (callback: (editor: ProviderEditor) => void) => {
        transform = callback
        return { dispose }
      }),
      reload,
      ...(host.configuredEnv || host.configuredApiKey
        ? { get: vi.fn(async (_input: unknown) => ({ data: { settings: { env: host.configuredEnv, apiKey: host.configuredApiKey } } })) }
        : {}),
    },
    session: {
      hook: vi.fn(async (name: string, callback: (event: unknown) => unknown) => {
        sessionHooks.set(name, callback)
        return { dispose }
      }),
      interrupt,
    },
    shell: {
      hook: vi.fn(async (name: string, callback: (event: unknown) => unknown) => {
        shellHooks.set(name, callback)
        return { dispose }
      }),
    },
    mcp: {
      transform: vi.fn(async (callback: (editor: unknown) => void) => {
        mcpTransform = callback
        return { dispose }
      }),
    },
    tool: {
      hook: vi.fn(async (name: string, callback: (event: { id: string; sessionID: string }) => Promise<void>) => {
        toolHooks.set(name, callback)
        return { dispose }
      }),
    },
    aisdk: {
      hook: vi.fn(async (name: string, callback: (event: unknown) => unknown) => {
        sdkHooks.set(name, callback)
        return { dispose }
      }),
    },
    event: {
      subscribe() {
        const stream = eventStream()
        streams.push(stream)
        return stream.iterator
      },
    },
  }
  const cleanup = await serverPlugin.setup(raw as unknown as Plugin.Context)
  if (typeof cleanup !== "function") throw new Error("setup did not return cleanup")
  cleanups.push(cleanup)
  await flush()
  return {
    directory,
    cleanup,
    reload,
    raw,
    interrupt,
    streams,
    startTool: (id: string, sessionID: string) => toolHooks.get("execute.before")!({ id, sessionID }),
    push(event: unknown) {
      for (const stream of streams) stream.push(event)
    },
    /** One model step, as the host announces it. */
    step: () => sessionHooks.get("context")!({}),
    /** Environment a shell command gets, starting from `env`. */
    async shellEnv(env: Record<string, string | undefined>) {
      const event = { command: "env", cwd: directory, timeout: 1, shell: "sh", env: { ...env } }
      await shellHooks.get("create.before")!(event)
      return event.env
    },
    /** MCP server configurations as the host starts them. */
    mcpServers<Config extends object>(servers: Record<string, Config>) {
      const configs = new Map(Object.entries(structuredClone(servers)))
      mcpTransform?.({ list: () => [...configs], update: (name: string, update: (config: Config) => void) => update(configs.get(name)!) })
      return Object.fromEntries(configs)
    },
    /** Metadata the integration transform publishes. */
    metadata() {
      const kiro: { metadata?: Record<string, unknown> } = {}
      integration!({ update: (_id: string, update: (ref: object) => void) => update(kiro), method: { update: () => {} } })
      return kiro.metadata
    },
    /** Registrations of the ways to connect, in order. */
    connectMethods() {
      const methods: Array<{ method: { type: string }; authorize?: (answer: unknown) => Promise<{ callback: Promise<unknown> }> }> = []
      integration!({ update: (_id: string, update: (ref: object) => void) => update({}), method: { update: (item: (typeof methods)[number]) => { methods.push(item) } } })
      return methods
    },
    transform(editor: ProviderEditor) {
      if (transform === undefined) throw new Error("provider transform not registered")
      transform(editor)
    },
    async sdk(options: Record<string, unknown>) {
      const event = { model: { modelID: "model-a" }, package: "kiro-acp-ai-provider", options, sdk: undefined as unknown }
      const hook = sdkHooks.get("sdk")
      if (hook === undefined) throw new Error("sdk hook not registered")
      await hook(event)
      return event.sdk
    },
    async language(sdk: unknown, context: number | undefined, options: Record<string, unknown> = {}, modelID = "model-a", output?: number) {
      const event = { model: { modelID, limit: { context, output } }, sdk, options, language: undefined as unknown }
      const hook = sdkHooks.get("language")
      if (hook === undefined) throw new Error("language hook not registered")
      await hook(event)
      return event.language
    },
    credentialChanged,
  }
}
