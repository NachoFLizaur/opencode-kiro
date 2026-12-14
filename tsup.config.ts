import { defineConfig } from "tsup"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { loadKiroModels } from "./scripts/kiro-models"

const root = fileURLToPath(new URL(".", import.meta.url))
const modelsDir = process.env.KIRO_MODELS_DIR ?? join(root, "models")

export default defineConfig({
  entry: { server: "src/server.ts", tui: "src/tui.ts" },
  format: ["esm"],
  dts: true,
  clean: true,
  esbuildPlugins: [{
    name: "kiro-models",
    setup(build) {
      build.onResolve({ filter: /^virtual:kiro-models$/ }, () => ({ path: "kiro-models", namespace: "kiro-models" }))
      build.onLoad({ filter: /.*/, namespace: "kiro-models" }, () => {
        const models = loadKiroModels(modelsDir)
        return {
          contents: `export default ${JSON.stringify(models)}`,
          loader: "js",
          watchFiles: models.map(({ id }) => join(modelsDir, `${id}.toml`)),
          watchDirs: [modelsDir],
        }
      })
    },
  }],
  // The host (opencode) provides the plugin API and TUI runtime; the SDK is
  // resolved separately by opencode's resolveSDK. None of these may be bundled.
  external: [
    "@opencode/plugin",
    "kiro-acp-ai-provider",
    "@opentui/core",
    "@opentui/keymap",
    "@opentui/solid",
    "solid-js",
  ],
})
