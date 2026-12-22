import type { ACPClientOptions, KiroACPProvider } from "kiro-acp-ai-provider"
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
const STATUS_PROBE_FAILURES = 3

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
  let failures = 0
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
      if (!active || disposed || current || options.probe?.busy()) return
      report(await options.probe?.run(settings))
      failures = 0
    } catch (error) {
      if ((error as Error | undefined)?.name === "AbortError") return
      failures++
      console.error("[opencode-kiro] could not determine the active engine", error)
    } finally {
      probeTimer = undefined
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
      else if (options.probe && failures < STATUS_PROBE_FAILURES) {
        probeTimer ??= setTimeout(() => void probeStatus(provider, settings), STATUS_PROBE_DELAY_MS)
      }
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

// kiro-cli may need ten seconds to exit; the host kills a standalone server three seconds after asking it to stop.
const PROBE_CLOSE_MS = 2_000

export type EngineProbe = ReturnType<typeof createEngineProbe>

/** Own the kiro-cli process a location may start, without a prompt, to learn its default engine. The answer
 * does not wait for that process to exit. */
export function createEngineProbe() {
  let current: AbortController | undefined
  let stopped: Promise<unknown> = Promise.resolve()

  const cancel = () => current?.abort()

  async function attempt(options: ProbeOptions, signal: AbortSignal): Promise<EngineStatus | undefined> {
    const sdk = await import("kiro-acp-ai-provider")
    signal.throwIfAborted()
    if (!("ACPClient" in sdk)) return undefined
    // The SDK's own model listing uses this agent, so probing adds no other workspace access.
    const client = new sdk.ACPClient({ ...options, agent: "kiro-acp-model-catalog" })
    if (!hasEngineStatus(client)) return undefined
    const stop = () => { stopped = Promise.allSettled([stopped, client.stop()]) }
    const cancelled = new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => { reject(signal.reason); stop() }, { once: true })
    })
    try {
      await Promise.race([client.start(), cancelled])
      signal.throwIfAborted()
      const status = readEngineStatus({ getClient: () => client } as KiroACPProvider)
      if (!status) throw new Error("Kiro engine is not ready for discovery")
      return status
    } finally {
      if (!signal.aborted) stop()
    }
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
    /** Waits briefly; a process still exiting has been told to stop and ends on its own. */
    async close(): Promise<void> {
      cancel()
      let timer: ReturnType<typeof setTimeout> | undefined
      const late = new Promise((resolve) => { timer = setTimeout(resolve, PROBE_CLOSE_MS) })
      await Promise.race([stopped, late])
      clearTimeout(timer)
    },
  }
}
