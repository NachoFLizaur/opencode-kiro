/** OpenCode kills a standalone server 3 s and its background service 5 s after asking it to stop. Kiro's
 * sessions are closed within the first second; only the exit of kiro-cli takes longer. */
export const STOP_WAIT_MS = 2_000

/** Await tasks for a bounded time and return their errors in order. Later errors are logged, not thrown. */
export async function settleWithin(ms: number, label: string, tasks: Promise<unknown>[]): Promise<unknown[]> {
  const errors: unknown[][] = []
  let returned = false
  const settled = Promise.all(tasks.map((task, index) => task.catch((error: unknown) => {
    if (returned) console.error(`[opencode-kiro] ${label} failed after cleanup had returned`, error)
    else errors[index] = [error]
  })))
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms)
    timer.unref()
  })
  await Promise.race([settled, limit])
  clearTimeout(timer)
  returned = true
  return errors.flat()
}
