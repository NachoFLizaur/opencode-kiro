import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"
import { loadKiroModels } from "./scripts/kiro-models"

const root = fileURLToPath(new URL(".", import.meta.url))
const modelsDir = join(root, "models")
const virtualId = "\0virtual:kiro-models"

export default defineConfig({
  plugins: [{
    name: "kiro-models",
    resolveId(id) { if (id === "virtual:kiro-models") return virtualId },
    load(id) {
      if (id !== virtualId) return
      const models = loadKiroModels(modelsDir)
      for (const { id: modelId } of models) this.addWatchFile(join(modelsDir, `${modelId}.toml`))
      this.addWatchFile(modelsDir)
      return `export default ${JSON.stringify(models)}`
    },
  }],
})
