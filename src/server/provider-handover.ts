// Replaces the Kiro processes of an account once another one is connected.
//
// A replaced provider takes no new request, finishes the answers it is streaming and is then shut down.
// The new account's requests wait for that, because the old process may still hold their Kiro sessions.
import type { KiroACPProvider } from "kiro-acp-ai-provider"
import { type KiroAccount, sameAccount } from "./account.js"
import type { ProviderAccount } from "./api-key.js"
import { settleWithin } from "./deadline.js"
import { ACCOUNT_CHANGED, type RequestGate, STILL_ANSWERING } from "./startup.js"

// A new message waits this long for the old account's running answers, and then this long for its process to
// exit. The SDK kills a kiro-cli that does not exit within about 14 s; going on earlier could find its session held.
const ANSWER_MS = 15_000
const EXIT_MS = 15_000

interface OwnedProvider extends ProviderAccount {
  readonly sdk: KiroACPProvider
  /** requests sent to it whose answers have not ended */
  readonly running: Set<object>
  readonly unsubscribe: Array<() => void>
  /** set once replaced; settles when its process has ended or had its time to */
  gone?: Promise<void>
  drained?: () => void
  /** set once its shutdown has begun, which cancels the tool calls it still holds */
  stopping?: boolean
  ending?: Promise<void>
}

export type ProviderHandover = ReturnType<typeof createHandover>

/** `sdks` and `cache` are the location's providers; `forgetModels` makes the host resolve its models again. */
export function createHandover(sdks: Set<KiroACPProvider>, cache: Map<string, KiroACPProvider>, forgetModels: () => void) {
  const owners = new WeakMap<object, OwnedProvider>()
  const replaced = new Set<OwnedProvider>()
  const foreign = (account: KiroAccount) => [...sdks].map((sdk) => owners.get(sdk))
    .filter((owner) => owner !== undefined && !owner.gone && !sameAccount(owner.account, account)) as OwnedProvider[]

  const shutdown = (owner: OwnedProvider) => {
    owner.stopping = true
    return (owner.ending ??= (async () => owner.sdk.shutdown())())
  }

  function replace(owner: OwnedProvider) {
    for (const [key, sdk] of cache) if (sdk === owner.sdk) cache.delete(key)
    replaced.add(owner)
    const answered = new Promise<void>((resolve) => { owner.drained = resolve })
    const exited = answered.then(() => shutdown(owner))
      .catch((error: unknown) => console.error("[opencode-kiro] shutdown of the former account's Kiro failed", error))
      .then(() => {
        sdks.delete(owner.sdk)
        for (const unsubscribe of owner.unsubscribe.splice(0)) unsubscribe()
      })
    owner.gone = answered.then(() => settleWithin(EXIT_MS, "former account", [exited])).then(() => { replaced.delete(owner) })
    if (!owner.running.size) owner.drained!()
  }

  async function wait(signal: AbortSignal): Promise<void> {
    const former = [...replaced]
    const gone = Promise.all(former.map((owner) => owner.gone))
    let timer: ReturnType<typeof setTimeout> | undefined
    let abort = () => {}
    const stopped = new Promise<never>((_resolve, reject) => { abort = () => reject(signal.reason) })
    signal.addEventListener("abort", abort, { once: true })
    try {
      await Promise.race([gone, stopped, new Promise<void>((resolve) => { timer = setTimeout(resolve, ANSWER_MS) })])
      if (former.some((owner) => owner.running.size)) throw new Error(STILL_ANSWERING)
      await Promise.race([gone, stopped])
    } finally {
      clearTimeout(timer)
      signal.removeEventListener("abort", abort)
    }
  }

  return {
    add(sdk: KiroACPProvider, account: ProviderAccount): OwnedProvider {
      const owner = { ...account, sdk, running: new Set<object>(), unsubscribe: [] }
      owners.set(sdk, owner)
      return owner
    },
    of: (sdk: object) => owners.get(sdk),
    /** Whether a provider in use belongs to another account. */
    differs: (account: KiroAccount) => foreign(account).length > 0,
    /** Replaces the providers of every other account than the one now connected. */
    connected(account: KiroAccount) {
      const former = foreign(account)
      if (!former.length) return
      former.forEach(replace)
      forgetModels()
    },
    /** Ends a provider; later calls share the first one's result. */
    shutdown: (sdk: KiroACPProvider) => shutdown(owners.get(sdk)!),
    gate(owner: OwnedProvider): RequestGate {
      const start = (request: object, signal: AbortSignal) => {
        signal.throwIfAborted()
        // The host may still hand out a model it had cached.
        if (owner.gone) { forgetModels(); throw new Error(ACCOUNT_CHANGED) }
        owner.running.add(request)
      }
      return {
        enter(request, signal) {
          if (owner.gone || !replaced.size) return start(request, signal)
          return wait(signal).then(() => start(request, signal))
        },
        leave(request) {
          if (owner.running.delete(request) && !owner.running.size) owner.drained?.()
        },
      }
    },
  }
}
