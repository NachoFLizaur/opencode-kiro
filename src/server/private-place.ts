// Where kiro-cli runs for an API key: apart from the login it stores, which it would prefer to the key.
//
// It looks for that login under HOME on macOS and XDG_DATA_HOME on Linux, so only this variable names a
// private directory. Kiro's settings, sessions and bundled runtime stay in the user's own places.
import { chmodSync, lstatSync, mkdirSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { PRIVATE_DIRECTORY } from "./startup.js"

/** Elsewhere no variable moves the stored login. */
export const separatesLogin = () => process.platform === "darwin" || process.platform === "linux"

const absolute = (value: string | undefined) => (value && isAbsolute(value) ? value : undefined)

const contains = (parent: string, child: string) => {
  const path = relative(parent, child)
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path)
}

function homeDirectory(value?: string): string {
  const home = absolute(value) ?? homedir()
  if (!isAbsolute(home)) throw new Error(`${PRIVATE_DIRECTORY} the home directory is not an absolute path`)
  return home
}

/** Variables that keep a key's kiro-cli apart from the stored login; creates its directory, throws if that is unsafe. */
export function privatePlace(configured: Record<string, string> | null | undefined): Record<string, string> {
  if (!separatesLogin()) return {}
  const env = { ...process.env, ...configured }
  const home = homeDirectory(env.HOME)
  // Kiro ignores a home that is relative or contains the user's. Its fallback would then be the private directory.
  const own = absolute(env.KIRO_HOME)
  const kiroHome = own && !contains(own, home) ? own : join(home, ".kiro")
  const directory = privateDirectory(kiroHome)
  const mac = process.platform === "darwin"
  const data = mac ? join(home, "Library", "Application Support") : absolute(env.XDG_DATA_HOME) ?? join(home, ".local", "share")
  // Kiro would otherwise unpack its runtime, several hundred megabytes, a second time.
  const runtime = { KIRO_RUNTIME_DIR: absolute(env.KIRO_RUNTIME_DIR) ?? join(data, "kiro-cli", "runtime") }
  return mac ? { HOME: directory, KIRO_HOME: kiroHome, ...runtime } : { XDG_DATA_HOME: directory, ...runtime }
}

/** One directory for all keys, next to the SDK's session records. */
function privateDirectory(kiroHome: string): string {
  const data = absolute(process.env.XDG_DATA_HOME) ?? join(homeDirectory(), ".local", "share")
  const directory = join(data, "opencode-kiro", "api-key-home")
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const info = lstatSync(directory)
    if (!info.isDirectory()) throw new Error(`${directory} is a link, not a directory`)
    if (info.uid !== process.getuid!()) throw new Error(`${directory} belongs to another user`)
    if ((info.mode & 0o777) !== 0o700) chmodSync(directory, 0o700)
    if (contains(realPath(kiroHome), realPath(directory))) throw new Error(`${directory} is inside KIRO_HOME`)
  } catch (error) {
    throw new Error(`${PRIVATE_DIRECTORY} ${(error as Error).message}`)
  }
  return directory
}

function realPath(path: string): string {
  try { return realpathSync.native(path) } catch { return resolve(path) }
}
