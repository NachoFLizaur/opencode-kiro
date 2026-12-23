import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "smol-toml"
import { afterEach, describe, expect, test, vi } from "vitest"
import { loadKiroModels, validateKiroModelEntries } from "../scripts/kiro-models"

const MINIMAL = `name = "Example"
description = "A model for testing metadata loading."
family = "claude-sonnet"
release_date = "2026-01-15"
last_updated = "2026-01-15"
attachment = true
reasoning = false
temperature = true
tool_call = true
open_weights = false

[limit]
context = 200_000
output = 64_000

[modalities]
input = ["text", "image"]
output = ["text"]
`

const directories: string[] = []

async function directory(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "kiro-models-"))
  directories.push(dir)
  return dir
}

async function fixture(text = MINIMAL, fileName = "example.toml"): Promise<string> {
  const dir = await directory()
  await writeFile(join(dir, fileName), text)
  return dir
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("Kiro model file loading", () => {
  test("rejects an output allowance greater than the context window", async () => {
    const dir = await fixture(MINIMAL.replace("output = 64_000", "output = 200_001"))
    expect(() => loadKiroModels(dir)).toThrow("example.toml: limit.output must not exceed limit.context")
  })

  test("accepts an output allowance equal to the context window", async () => {
    const dir = await fixture(MINIMAL.replace("output = 64_000", "output = 200_000"))
    expect(loadKiroModels(dir)[0].output).toBe(200_000)
  })

  test("loads a minimal model and projects only consumed metadata", async () => {
    expect(loadKiroModels(await fixture())).toEqual([{
      id: "example",
      name: "Example",
      family: "claude-sonnet",
      releaseDate: "2026-01-15",
      temperature: true,
      toolCall: true,
      inputModalities: ["text", "image"],
      outputModalities: ["text"],
      context: 200000,
      output: 64000,
      efforts: [],
    }])
  })

  test("loads twenty-eight models from the repository", () => {
    const models = loadKiroModels(fileURLToPath(new URL("../models/", import.meta.url)))
    expect(models).toHaveLength(28)
    expect(new Set(models.map(({ id }) => id)).size).toBe(28)
  })

  test("the build ignores a model directory from the environment", async () => {
    vi.stubEnv("KIRO_MODELS_DIR", await fixture())
    try {
      const { default: config } = await import("../tsup.config")
      const [plugin] = (config as { esbuildPlugins: { setup(build: unknown): void }[] }).esbuildPlugins
      let load!: () => { contents: string }
      plugin.setup({ onResolve() {}, onLoad(_: unknown, callback: typeof load) { load = callback } })
      const models = loadKiroModels(fileURLToPath(new URL("../models/", import.meta.url)))
      expect(load().contents).toBe(`export default ${JSON.stringify(models)}`)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  test.each([
    ["claude-sonnet-4.6", "2025-08-31"],
    ["claude-sonnet-4.5", "2025-01-31"],
    ["qwen3-coder-next", undefined],
  ])("retains the published knowledge date for %s", async (id, knowledge) => {
    const text = await readFile(new URL(`../models/${id}.toml`, import.meta.url), "utf8")
    expect(parse(text).knowledge).toBe(knowledge)
  })

  test("sorts ids rather than file names", async () => {
    const dir = await fixture(MINIMAL, "example-5.5.toml")
    await writeFile(join(dir, "example-5.toml"), MINIMAL)
    expect(loadKiroModels(dir).map(({ id }) => id)).toEqual(["example-5", "example-5.5"])
  })

  test("ignores dotfiles, other extensions and nested directories", async () => {
    const dir = await fixture()
    await writeFile(join(dir, ".hidden.toml"), "not valid TOML")
    await writeFile(join(dir, "notes.txt"), "not valid TOML")
    await mkdir(join(dir, "nested.toml"))
    await writeFile(join(dir, "nested.toml", "other.toml"), MINIMAL)
    expect(loadKiroModels(dir).map(({ id }) => id)).toEqual(["example"])
  })

  test.each(["2026-01", "2026-01-15", "2024-02-29", "2000-02-29"])(
    "accepts quoted knowledge date %s", async (knowledge) => {
      const dir = await fixture(`knowledge = "${knowledge}"\n${MINIMAL}`)
      expect(loadKiroModels(dir)).toHaveLength(1)
    },
  )

  test("accepts empty reasoning options for reasoning models", async () => {
    const dir = await fixture(`reasoning_options = []\n${MINIMAL.replace("reasoning = false", "reasoning = true")}`)
    expect(loadKiroModels(dir)[0].efforts).toEqual([])
  })

  test("projects effort options in order and drops null strings", async () => {
    const text =
      `reasoning_options = [{ type = "effort", values = ["null", "none", "minimal", "low", "medium", "high", "xhigh", "max", "default"] }]\n${MINIMAL.replace("reasoning = false", "reasoning = true")}`
    expect(loadKiroModels(await fixture(text))[0].efforts).toEqual([
      "none", "minimal", "low", "medium", "high", "xhigh", "max", "default",
    ])
  })

  test("accepts toggle and token budget options without projecting efforts", async () => {
    const text = `reasoning_options = [{ type = "toggle" }, { type = "budget_tokens", min = -1, max = 1024 }]\n${MINIMAL.replace("reasoning = false", "reasoning = true")}`
    expect(loadKiroModels(await fixture(text))[0].efforts).toEqual([])
  })

  test("rejects authored cost tables", async () => {
    const text = `structured_output = true
status = "beta"
interleaved = { field = "reasoning_content" }
${MINIMAL}
[cost]
input = 0
output = 1
tiers = [{ input = 0, output = 2, reasoning = 1, tier = { type = "context", size = 200000 } }]
[provider]
npm = "example-provider"
api = "https://example.com"
shape = "responses"
body = { stream = true, options = [1, "text"] }
headers = { version = "1" }
[experimental.modes.fast]
cost = { input = 1, output = 2, reasoning = 1 }
provider = { body = { speed = "fast" }, headers = { version = "2" } }
`
    const dir = await fixture(text)
    expect(() => loadKiroModels(dir)).toThrow("[kiro-models] example.toml: cost is not used; credits are not encoded - remove the [cost] table")
  })

  test.each([
    { field: "cost", text: `${MINIMAL}\n[cost]\n` },
    { field: "cost", text: `${MINIMAL}\n[cost]\ninput = 0\noutput = 0\nsurprise = true\n` },
    { field: "cost", text: `reasoning_options = []\n${MINIMAL.replace("reasoning = false", "reasoning = true")}\n[cost]\ninput = 0\noutput = 0\n` },
    { field: "experimental.modes.fast.cost", text: `${MINIMAL}\n[experimental.modes.fast]\ncost = { input = 1, output = 2, reasoning = 1 }\n` },
  ])("rejects unused $field metadata", async ({ field, text }) => {
    const dir = await fixture(text)
    expect(() => loadKiroModels(dir)).toThrow(`[kiro-models] example.toml: ${field} is not used; credits are not encoded - remove the [${field}] table`)
  })

  test("reports the file and syntax for malformed TOML", async () => {
    const dir = await fixture('name = "unfinished')
    expect(() => loadKiroModels(dir)).toThrow("[kiro-models] example.toml: syntax ")
  })

  test.each([
    "name", "description", "family", "release_date", "last_updated", "attachment",
    "reasoning", "temperature", "tool_call", "open_weights",
  ])("reports a missing %s field", async (field) => {
    const text = MINIMAL.split("\n").filter((line) => !line.startsWith(`${field} =`)).join("\n")
    const dir = await fixture(text)
    expect(() => loadKiroModels(dir)).toThrow(`[kiro-models] example.toml: ${field} is required`)
  })

  test.each([
    { field: "limit.context", line: "context = 200_000" },
    { field: "limit.output", line: "output = 64_000" },
    { field: "modalities.input", line: 'input = ["text", "image"]' },
    { field: "modalities.output", line: 'output = ["text"]' },
  ])("reports a missing $field field", async ({ field, line }) => {
    const dir = await fixture(MINIMAL.replace(`${line}\n`, ""))
    expect(() => loadKiroModels(dir)).toThrow(`[kiro-models] example.toml: ${field} is required`)
  })

  test.each([
    { field: "surprise", text: `surprise = true\n${MINIMAL}` },
    { field: "base_model", text: `base_model = "example/model"\n${MINIMAL}` },
    { field: "canonical_model_id", text: `canonical_model_id = "example/model"\n${MINIMAL}` },
    { field: "limit.surprise", text: MINIMAL.replace("[limit]", "[limit]\nsurprise = true") },
    { field: "modalities.surprise", text: `${MINIMAL}surprise = true\n` },
    { field: "provider.surprise", text: `${MINIMAL}\n[provider]\nsurprise = true\n` },
    { field: "interleaved.surprise", text: `interleaved = { field = "reasoning_content", surprise = true }\n${MINIMAL}` },
    { field: "experimental.surprise", text: `${MINIMAL}\n[experimental]\nsurprise = true\n` },
    { field: "experimental.modes.fast.surprise", text: `${MINIMAL}\n[experimental.modes.fast]\nsurprise = true\n` },
    {
      field: "reasoning_options[0].surprise",
      text: `reasoning_options = [{ type = "toggle", surprise = true }]\n${MINIMAL.replace("reasoning = false", "reasoning = true")}`,
    },
  ])("rejects unknown $field keys", async ({ field, text }) => {
    const dir = await fixture(text)
    expect(() => loadKiroModels(dir)).toThrow(`[kiro-models] example.toml: ${field} is not allowed`)
  })

  test("rejects an explicit id even when it matches the file name", async () => {
    const dir = await fixture(`id = "example"\n${MINIMAL}`)
    expect(() => loadKiroModels(dir)).toThrow("[kiro-models] example.toml: id ")
  })

  test.each(["bad name.toml", "Uppercase.toml", "-example.toml"])(
    "rejects invalid file name %s", async (fileName) => {
      const dir = await fixture(MINIMAL, fileName)
      expect(() => loadKiroModels(dir)).toThrow(`[kiro-models] ${fileName}: id has an invalid file name`)
    },
  )

  test("rejects duplicate ids without relying on filesystem case sensitivity", () => {
    expect(() => validateKiroModelEntries([
      { fileName: "example.toml", text: MINIMAL },
      { fileName: "EXAMPLE.toml", text: MINIMAL },
    ])).toThrow("[kiro-models] EXAMPLE.toml: id duplicates example.toml (case-insensitive)")
  })

  test.each([
    { field: "name", from: 'name = "Example"', to: "name = false" },
    { field: "description", from: 'description = "A model for testing metadata loading."', to: 'description = ""' },
    { field: "family", from: 'family = "claude-sonnet"', to: 'family = " "' },
    { field: "attachment", from: "attachment = true", to: 'attachment = "true"' },
    { field: "reasoning", from: "reasoning = false", to: "reasoning = 0" },
    { field: "temperature", from: "temperature = true", to: "temperature = 1" },
    { field: "tool_call", from: "tool_call = true", to: 'tool_call = "yes"' },
    { field: "open_weights", from: "open_weights = false", to: "open_weights = []" },
    { field: "modalities.input", from: 'input = ["text", "image"]', to: 'input = "text"' },
    { field: "modalities.input", from: 'input = ["text", "image"]', to: "input = []" },
    { field: "modalities.output[0]", from: 'output = ["text"]', to: "output = [1]" },
    { field: "modalities.output[0]", from: 'output = ["text"]', to: 'output = ["unknown"]' },
    { field: "limit", from: "[limit]\ncontext = 200_000\noutput = 64_000", to: 'limit = "large"' },
  ])("rejects incorrect types or values for $field", async ({ field, from, to }) => {
    const dir = await fixture(MINIMAL.replace(from, to))
    expect(() => loadKiroModels(dir)).toThrow(`[kiro-models] example.toml: ${field} `)
  })

  test.each(["release_date", "last_updated", "knowledge"])(
    "requires a quoted string for %s", async (field) => {
      const text = field === "knowledge" ? `knowledge = 2026-01-15\n${MINIMAL}` : MINIMAL.replace(`${field} = "2026-01-15"`, `${field} = 2026-01-15`)
      const dir = await fixture(text)
      expect(() => loadKiroModels(dir)).toThrow(`[kiro-models] example.toml: ${field} must be a quoted date string`)
    },
  )

  test.each([
    { field: "release_date", value: "2026-02-29" },
    { field: "release_date", value: "2026-01" },
    { field: "last_updated", value: "2026-04-31" },
    { field: "last_updated", value: "2026-00-01" },
    { field: "knowledge", value: "2026-13" },
    { field: "knowledge", value: "2026-01-00" },
    { field: "knowledge", value: "1900-02-29" },
    { field: "knowledge", value: "January 2026" },
  ])("rejects invalid $field date $value", async ({ field, value }) => {
    const text = field === "knowledge" ? `knowledge = "${value}"\n${MINIMAL}` : MINIMAL.replace(`${field} = "2026-01-15"`, `${field} = "${value}"`)
    const dir = await fixture(text)
    expect(() => loadKiroModels(dir)).toThrow(`[kiro-models] example.toml: ${field} `)
  })

  test("forbids reasoning options when reasoning is false", async () => {
    const dir = await fixture(`reasoning_options = []\n${MINIMAL}`)
    expect(() => loadKiroModels(dir)).toThrow("[kiro-models] example.toml: reasoning_options is forbidden")
  })

  test("requires reasoning options when reasoning is true", async () => {
    const dir = await fixture(MINIMAL.replace("reasoning = false", "reasoning = true"))
    expect(() => loadKiroModels(dir)).toThrow("[kiro-models] example.toml: reasoning_options is required (use reasoning_options = [] when the model has no effort options)")
  })

  test("forbids cost metadata when reasoning is false", async () => {
    const dir = await fixture(`${MINIMAL}\n[cost]\ninput = 0\noutput = 0\nreasoning = 1\n`)
    expect(() => loadKiroModels(dir)).toThrow("[kiro-models] example.toml: cost is not used; credits are not encoded - remove the [cost] table")
  })

  test.each([
    { field: "reasoning_options", options: "true" },
    { field: "reasoning_options[0].type", options: '[{ type = "unknown" }]' },
    { field: "reasoning_options[0].values", options: '[{ type = "effort" }]' },
    { field: "reasoning_options[0].values[0]", options: '[{ type = "effort", values = ["extreme"] }]' },
    { field: "reasoning_options[0].values[0]", options: '[{ type = "effort", values = [1] }]' },
    { field: "reasoning_options[0].values[1]", options: '[{ type = "effort", values = ["high", "high"] }]' },
    { field: "reasoning_options[1].values[0]", options: '[{ type = "effort", values = ["high"] }, { type = "effort", values = ["high"] }]' },
    { field: "reasoning_options[0].min", options: '[{ type = "budget_tokens", min = -2 }]' },
    { field: "reasoning_options[0].min", options: '[{ type = "budget_tokens", min = 2, max = 1 }]' },
  ])("rejects invalid $field options", async ({ field, options }) => {
    const dir = await fixture(`reasoning_options = ${options}\n${MINIMAL.replace("reasoning = false", "reasoning = true")}`)
    expect(() => loadKiroModels(dir)).toThrow(`[kiro-models] example.toml: ${field} `)
  })

  test.each(["0", "-1", "1.5", '"large"', "inf"])(
    "rejects invalid context limit %s", async (value) => {
      const dir = await fixture(MINIMAL.replace("context = 200_000", `context = ${value}`))
      expect(() => loadKiroModels(dir)).toThrow("[kiro-models] example.toml: limit.context must be a positive safe integer")
    },
  )

  test.each(["0", "-1", "1.5"])("rejects invalid output limit %s", async (value) => {
    const dir = await fixture(MINIMAL.replace("output = 64_000", `output = ${value}`))
    expect(() => loadKiroModels(dir)).toThrow("[kiro-models] example.toml: limit.output must be a positive safe integer")
  })

  test("validates the optional input limit", async () => {
    const dir = await fixture(MINIMAL.replace("[limit]", "[limit]\ninput = 0"))
    expect(() => loadKiroModels(dir)).toThrow("[kiro-models] example.toml: limit.input must be a positive safe integer")
  })

  test("rejects an empty directory", async () => {
    const dir = await directory()
    expect(() => loadKiroModels(dir)).toThrow(`[kiro-models] ${dir}: files must contain at least one TOML file`)
  })

  test("resolves relative directory paths in errors", async () => {
    const dir = await directory()
    expect(() => loadKiroModels(relative(process.cwd(), dir))).toThrow(`[kiro-models] ${dir}: files must contain at least one TOML file`)
  })

  test("includes the resolved directory when it cannot be read", async () => {
    const dir = join(await directory(), "missing")
    expect(() => loadKiroModels(relative(process.cwd(), dir))).toThrow(`[kiro-models] ${dir}: files cannot be read:`)
  })

  test("requires a TOML file even when other files exist", async () => {
    const dir = await fixture("notes", "notes.txt")
    expect(() => loadKiroModels(dir)).toThrow(`[kiro-models] ${dir}: files must contain at least one TOML file`)
  })
})
