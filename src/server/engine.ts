import type { ACPClient, ACPClientOptions, KiroACPProvider } from "kiro-acp-ai-provider"
import type { Plugin } from "@opencode/plugin"
import { ENGINE_RPC } from "../engine-rpc.js"
import { KIRO_INTEGRATION_ID } from "./auth.js"

export interface EngineStatus {
  engine: "v2" | "v3"
  selection: "default" | "explicit"
  ready: boolean
  fallbackReason?: string
}

type ProbeOptions = Pick<ACPClientOptions, "cwd" | "env">

// Lets a call that uses the provider's own client report first.
const STATUS_PROBE_DELAY_MS = 5_000

export type EngineReporter = ReturnType<typeof createEngineReporter>

/** Report changes through logs/RPC, never provider reloads; disposal disables notices. */
export function createEngineReporter(
  context: Plugin.Context,
  options: { engine?: "v2" | "v3"; probe?: EngineProbe } = {},
) {
  let current: EngineStatus | undefined
  let source: KiroACPProvider | undefined
  let disposed = false
  let probeTimer: ReturnType<typeof setTimeout> | undefined
  let emit: ((status: EngineStatus) => Promise<void>) | undefined
  /** Forget a status whose provider process has since stopped. */
  const read = () => {
    if (source && !readEngineStatus(source)) source = current = undefined
    return current
  }
  const publish = (status: EngineStatus) => {
    if (JSON.stringify(status) === JSON.stringify(current)) return
    current = status
    console.error(`[opencode-kiro] active engine: ${status.engine} (${status.selection})${status.fallbackReason ? `; fallback: ${status.fallbackReason}` : ""}`)
    void Promise.resolve().then(() => { if (!disposed) return emit?.(status) }).catch(() => {})
  }
  /** A probe says which engine would start; a running provider knows better. */
  const report = (status: EngineStatus | undefined) => {
    if (disposed || !status) return
    read()
    if (!source) publish(status)
  }
  const observe = (provider: KiroACPProvider, status: EngineStatus | undefined) => {
    if (disposed) return
    if (!status) { read(); return }
    source = provider
    publish(status)
  }
  const probeStatus = async (provider: KiroACPProvider, settings: ProbeOptions) => {
    try {
      const active = await context.integration.connection.active(KIRO_INTEGRATION_ID)
      observe(provider, readEngineStatus(provider))
      if (active && !disposed && !current && !options.probe?.busy()) report(await options.probe?.run(settings))
    } catch (error) {
      if ((error as Error | undefined)?.name === "AbortError") return
      console.error("[opencode-kiro] could not determine the active engine", error)
    }
  }
  return {
    read,
    report,
    observe,
    dispose: () => { disposed = true; emit = undefined; clearTimeout(probeTimer) },
    async register(): Promise<() => Promise<void>> {
      if (typeof context.rpc?.register !== "function") return async () => {}
      try {
        const registration = await context.rpc.register(ENGINE_RPC, { status: async () => read() ?? null })
        if (!disposed) emit = (status) => registration.events.emit("changed", { ...status })
        return async () => { emit = undefined; await registration.dispose() }
      } catch (error) {
        console.error("[opencode-kiro] engine notices unavailable; using the server log", error)
        return async () => {}
      }
    },
    /** Calls without tools run on a client the provider does not expose, so its own status may stay unknown. */
    succeeded(provider: KiroACPProvider, settings: ProbeOptions) {
      if (disposed || read() || !hasEngineStatus(provider.getClient?.())) return
      if (options.engine) publish({ engine: options.engine, selection: "explicit", ready: true })
      else if (options.probe) probeTimer ??= setTimeout(() => void probeStatus(provider, settings), STATUS_PROBE_DELAY_MS)
    },
  }
}

/** Observe startup without changing model results or receivers, ignoring unavailable status. */
export function observeEngineModel<T>(
  model: T,
  provider: KiroACPProvider,
  report: (status: EngineStatus | undefined) => void,
  beforeRequest?: () => void,
  onSuccess?: () => void,
): T {
  if (typeof model !== "object" || model === null) return model
  const methods = model as Record<string, unknown>
  if (!["doStream", "doGenerate"].some((key) => typeof methods[key] === "function")) return model
  return new Proxy(model, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver)
      if ((key === "doStream" || key === "doGenerate") && typeof value === "function") {
        return async (...args: unknown[]) => {
          beforeRequest?.()
          let succeeded = false
          try {
            const result = await Reflect.apply(value, target, args)
            succeeded = true
            return result
          } finally {
            try {
              report(readEngineStatus(provider))
              if (succeeded) onSuccess?.()
            } catch {}
          }
        }
      }
      return value
    },
  })
}

/** Older SDKs have no engine status and ignore the engine option. */
export function hasEngineStatus(client: unknown): boolean {
  return typeof (client as { getEngineStatus?: unknown } | undefined)?.getEngineStatus === "function"
}

/** Only ready, validated SDK status may become an active-engine claim. */
export function readEngineStatus(provider: KiroACPProvider): EngineStatus | undefined {
  if (typeof provider.getClient !== "function") return undefined
  const client = provider.getClient()
  if (!hasEngineStatus(client)) return undefined
  const status = client.getEngineStatus() as Partial<EngineStatus> | undefined
  if (status?.ready !== true || (status.engine !== "v2" && status.engine !== "v3") ||
    (status.selection !== "default" && status.selection !== "explicit")) return undefined
  return { engine: status.engine, selection: status.selection, ready: true,
    ...(typeof status.fallbackReason === "string" ? { fallbackReason: status.fallbackReason } : {}) }
}

/** Missing SDK status APIs preserve legacy catalogue behavior. */
export async function supportsEngineStatus(): Promise<boolean> {
  try {
    const sdk = await import("kiro-acp-ai-provider")
    return "ACPClient" in sdk && typeof sdk.ACPClient === "function" &&
      typeof (sdk.ACPClient.prototype as { getEngineStatus?: unknown } | undefined)?.getEngineStatus === "function"
  } catch {
    return false
  }
}

const PROBE_STOP_MS = 10_000
const PROBE_POLL_MS = 25
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export type EngineProbe = ReturnType<typeof createEngineProbe>

/** Own the one kiro-cli process a location may start, without a prompt, to learn its default engine. */
export function createEngineProbe() {
  let current: AbortController | undefined
  let stopped: Promise<unknown> = Promise.resolve()

  const cancel = () => current?.abort()
  async function stoppedInTime(): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), PROBE_STOP_MS) })
    try { return await Promise.race([stopped.then(() => true), late]) } finally { clearTimeout(timer) }
  }

  async function attempt(options: ProbeOptions, signal: AbortSignal): Promise<EngineStatus | undefined> {
    const inTime = await stoppedInTime()
    signal.throwIfAborted()
    if (!inTime) console.error("[opencode-kiro] the previous engine probe is still stopping; starting another")
    const sdk = await import("kiro-acp-ai-provider")
    signal.throwIfAborted()
    if (!("ACPClient" in sdk)) return undefined
    // The SDK's own model listing uses this agent, so probing adds no other workspace access.
    const client = new sdk.ACPClient({ ...options, agent: "kiro-acp-model-catalog" })
    if (!hasEngineStatus(client)) return undefined
    const started = client.start()
    const finished = stopAfterStart(client, started, signal)
    stopped = Promise.allSettled([stopped, finished])
    let status: EngineStatus | undefined
    try {
      await started
      status = readEngineStatus({ getClient: () => client } as KiroACPProvider)
    } finally {
      await finished
      signal.throwIfAborted()
    }
    if (!status) throw new Error("Kiro engine is not ready for discovery")
    return status
  }

  return {
    cancel,
    busy: () => current !== undefined,
    /** Resolve undefined on SDKs without engine status; reject once cancelled or superseded. */
    async run(options: ProbeOptions): Promise<EngineStatus | undefined> {
      cancel()
      const own = current = new AbortController()
      try { return await attempt(options, own.signal) } finally { if (current === own) current = undefined }
    },
    async close(): Promise<void> {
      cancel()
      if (!await stoppedInTime()) console.error("[opencode-kiro] an engine probe is still stopping")
    },
  }
}

// Stopping before the child exists would hang start(), and a stopped v3 start may still go on to v2.
async function stopAfterStart(client: ACPClient, started: Promise<unknown>, signal: AbortSignal): Promise<void> {
  let settled = false
  const settle = started.then(() => {}, () => {}).then(() => { settled = true })
  await Promise.race([settle, new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))])
  while (!settled) {
    if (client.isRunning()) await client.stop().catch(() => {})
    await Promise.race([settle, delay(PROBE_POLL_MS)])
  }
  await client.stop()
}
