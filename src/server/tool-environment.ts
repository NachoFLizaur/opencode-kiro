import type { Plugin } from "@opencode/plugin"
import { KIRO_API_KEY } from "./account.js"

const isKey = (name: string) => (process.platform === "win32" ? name.toUpperCase() : name) === KIRO_API_KEY

type Registration = Awaited<ReturnType<Plugin.Context["shell"]["hook"]>>

/** Keep KIRO_API_KEY out of shell commands and, if the server has it, of local MCP servers whose configuration
 * does not set it. Never rejects; a host without these interfaces is left as it is. */
export async function registerToolEnvironment(context: Plugin.Context): Promise<() => Promise<void>> {
  // Registered without the variable too: a client can send its own environment.
  const shell = await register("shell commands", () => context.shell?.hook?.("create.before", ({ env }) => {
    for (const name of Object.keys(env)) if (isKey(name)) delete env[name]
  }))
  // Removed by the host with the plugin: removing it here would restart the servers with the key.
  if (process.env[KIRO_API_KEY]) {
    await register("MCP servers", () => context.mcp?.transform?.((editor) => {
      for (const [name] of editor.list()) {
        editor.update(name, (server) => {
          if (server.type !== "local" || Object.keys(server.environment ?? {}).some(isKey)) return
          server.environment = { [KIRO_API_KEY]: "", ...server.environment }
        })
      }
    }))
  }
  return async () => { await shell?.dispose() }
}

async function register(target: string, start: () => Promise<Registration> | undefined): Promise<Registration | undefined> {
  try {
    return await start()
  } catch {
    // The host's own error is dropped: its text is not known to be free of the key.
    console.error(`[opencode-kiro] ${KIRO_API_KEY} could not be hidden from ${target}`)
  }
}
