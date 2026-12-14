import { readdirSync, readFileSync, type Dirent } from "node:fs"
import { basename, join, resolve } from "node:path"
import { parse } from "smol-toml"

export interface BundledKiroModel {
  readonly id: string
  readonly name: string
  readonly family: string
  readonly releaseDate: string
  readonly temperature: boolean
  readonly toolCall: boolean
  readonly inputModalities: readonly string[]
  readonly outputModalities: readonly string[]
  readonly context: number
  readonly output: number
  readonly efforts: readonly string[]
}

export interface KiroModelFile {
  readonly fileName: string
  readonly text: string
}

const MODEL_KEYS = [
  "type", "name", "description", "family", "attachment", "reasoning",
  "reasoning_options", "tool_call", "interleaved", "structured_output",
  "temperature", "knowledge", "release_date", "last_updated", "modalities",
  "open_weights", "limit", "status", "experimental", "provider", "cost",
]
const MODALITIES = ["text", "audio", "image", "video", "pdf"]
const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "default"]

function fail(file: string, field: string, problem: string): never {
  throw new Error(`[kiro-models] ${basename(file)}: ${field} ${problem}`)
}

function table(value: unknown, file: string, field: string): Record<string, unknown> {
  if (value === undefined) fail(file, field, "is required")
  if (value === null || typeof value !== "object" || Array.isArray(value) || value instanceof Date) {
    fail(file, field, "must be a table")
  }
  return value as Record<string, unknown>
}

function keys(data: Record<string, unknown>, allowed: readonly string[], file: string, field = ""): void {
  for (const key of Object.keys(data)) {
    if (!allowed.includes(key)) fail(file, field ? `${field}.${key}` : key, "is not allowed")
  }
}

function string(value: unknown, file: string, field: string): string {
  if (value === undefined) fail(file, field, "is required")
  if (typeof value !== "string" || value.trim().length === 0) fail(file, field, "must be a non-empty string")
  return value
}

function boolean(value: unknown, file: string, field: string): boolean {
  if (value === undefined) fail(file, field, "is required")
  if (typeof value !== "boolean") fail(file, field, "must be a boolean")
  return value
}

function array(value: unknown, file: string, field: string): unknown[] {
  if (value === undefined) fail(file, field, "is required")
  if (!Array.isArray(value)) fail(file, field, "must be an array")
  return value
}

function number(value: unknown, file: string, field: string, min: number): number {
  if (value === undefined) fail(file, field, "is required")
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) {
    fail(file, field, `must be a finite number of at least ${min}`)
  }
  return value
}

function positiveInteger(value: unknown, file: string, field: string): number {
  if (value === undefined) fail(file, field, "is required")
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    fail(file, field, "must be a positive safe integer")
  }
  return value
}

function choice(value: unknown, allowed: readonly string[], file: string, field: string): string {
  if (typeof value !== "string" || !allowed.includes(value)) {
    fail(file, field, `must be one of ${allowed.join(", ")}`)
  }
  return value
}

function date(value: unknown, file: string, field: string, allowMonth = false): string {
  if (value === undefined) fail(file, field, "is required")
  if (typeof value !== "string") fail(file, field, "must be a quoted date string")
  const pattern = allowMonth ? /^\d{4}-\d{2}(-\d{2})?$/ : /^\d{4}-\d{2}-\d{2}$/
  if (!pattern.test(value)) fail(file, field, `must use ${allowMonth ? "YYYY-MM or YYYY-MM-DD" : "YYYY-MM-DD"}`)
  const [year, month, day] = value.split("-").map(Number)
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const days = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  if (month < 1 || month > 12 || (day !== undefined && (day < 1 || day > days[month - 1]))) {
    fail(file, field, "must be a valid calendar date")
  }
  return value
}

function modalities(value: unknown, file: string, field: string): string[] {
  const values = array(value, file, field)
  if (values.length === 0) fail(file, field, "must not be empty")
  return values.map((item, index) => choice(item, MODALITIES, file, `${field}[${index}]`))
}

function efforts(value: unknown, reasoning: boolean, file: string): string[] {
  if (!reasoning) {
    if (value !== undefined) fail(file, "reasoning_options", "is forbidden when reasoning is false")
    return []
  }
  if (value === undefined) fail(file, "reasoning_options", "is required (use reasoning_options = [] when the model has no effort options)")
  const result: string[] = []
  for (const [index, item] of array(value, file, "reasoning_options").entries()) {
    const field = `reasoning_options[${index}]`
    const option = table(item, file, field)
    const type = choice(option.type, ["effort", "toggle", "budget_tokens"], file, `${field}.type`)
    keys(option, type === "effort" ? ["type", "values"] : type === "toggle" ? ["type"] : ["type", "min", "max"], file, field)
    if (type === "effort") {
      for (const [valueIndex, item] of array(option.values, file, `${field}.values`).entries()) {
        if (item === null || item === "null") continue
        const effort = choice(item, EFFORTS, file, `${field}.values[${valueIndex}]`)
        if (result.includes(effort)) fail(file, `${field}.values[${valueIndex}]`, `duplicates effort ${effort}`)
        result.push(effort)
      }
    }
    if (type === "budget_tokens") {
      const min = option.min === undefined ? undefined : number(option.min, file, `${field}.min`, -1)
      const max = option.max === undefined ? undefined : number(option.max, file, `${field}.max`, 0)
      if (min !== undefined && max !== undefined && min > max) fail(file, `${field}.min`, "must not exceed max")
    }
  }
  return result
}

function rejectCost(file: string, field: string): never {
  fail(file, field, `is not used; credits are not encoded - remove the [${field}] table`)
}

function json(value: unknown, file: string, field: string): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return
  if (typeof value === "number" && Number.isFinite(value)) return
  if (Array.isArray(value)) {
    value.forEach((item, index) => json(item, file, `${field}[${index}]`))
    return
  }
  if (value !== null && typeof value === "object" && !(value instanceof Date)) {
    for (const [key, item] of Object.entries(value)) json(item, file, `${field}.${key}`)
    return
  }
  fail(file, field, "must be a JSON value")
}

function provider(value: unknown, file: string, field: string, mode = false): void {
  const data = table(value, file, field)
  keys(data, mode ? ["body", "headers"] : ["npm", "api", "shape", "body", "headers"], file, field)
  for (const key of ["npm", "api"]) {
    if (data[key] !== undefined && typeof data[key] !== "string") fail(file, `${field}.${key}`, "must be a string")
  }
  if (data.shape !== undefined) choice(data.shape, ["responses", "completions"], file, `${field}.shape`)
  if (data.body !== undefined) {
    for (const [key, item] of Object.entries(table(data.body, file, `${field}.body`))) json(item, file, `${field}.body.${key}`)
  }
  if (data.headers !== undefined) {
    for (const [key, item] of Object.entries(table(data.headers, file, `${field}.headers`))) {
      if (typeof item !== "string") fail(file, `${field}.headers.${key}`, "must be a string")
    }
  }
}

function optionalMetadata(data: Record<string, unknown>, file: string): void {
  if (data.type !== undefined) string(data.type, file, "type")
  if (data.structured_output !== undefined) boolean(data.structured_output, file, "structured_output")
  if (data.knowledge !== undefined) date(data.knowledge, file, "knowledge", true)
  if (data.status !== undefined) choice(data.status, ["alpha", "beta", "deprecated"], file, "status")
  if (data.interleaved !== undefined && data.interleaved !== true) {
    const interleaved = table(data.interleaved, file, "interleaved")
    keys(interleaved, ["field"], file, "interleaved")
    choice(interleaved.field, ["reasoning_content", "reasoning_details"], file, "interleaved.field")
  }
  if (data.cost !== undefined) rejectCost(file, "cost")
  if (data.provider !== undefined) provider(data.provider, file, "provider")
  if (data.experimental !== undefined) {
    const experimental = table(data.experimental, file, "experimental")
    keys(experimental, ["modes"], file, "experimental")
    if (experimental.modes !== undefined) {
      for (const [name, item] of Object.entries(table(experimental.modes, file, "experimental.modes"))) {
        const field = `experimental.modes.${name}`
        const mode = table(item, file, field)
        keys(mode, ["cost", "provider"], file, field)
        if (mode.cost !== undefined) rejectCost(file, `${field}.cost`)
        if (mode.provider !== undefined) provider(mode.provider, file, `${field}.provider`, true)
      }
    }
  }
}

function model({ fileName: file, text }: KiroModelFile, id: string): BundledKiroModel {
  let parsed: unknown
  try {
    parsed = parse(text)
  } catch (error) {
    fail(file, "syntax", `is invalid TOML: ${error instanceof Error ? error.message : String(error)}`)
  }
  const data = table(parsed, file, "model")
  if (Object.hasOwn(data, "id")) fail(file, "id", "must come from the file name, not an explicit key")
  keys(data, MODEL_KEYS, file)
  const name = string(data.name, file, "name")
  string(data.description, file, "description")
  const family = string(data.family, file, "family")
  const releaseDate = date(data.release_date, file, "release_date")
  date(data.last_updated, file, "last_updated")
  boolean(data.attachment, file, "attachment")
  const reasoning = boolean(data.reasoning, file, "reasoning")
  const temperature = boolean(data.temperature, file, "temperature")
  const toolCall = boolean(data.tool_call, file, "tool_call")
  boolean(data.open_weights, file, "open_weights")
  const options = efforts(data.reasoning_options, reasoning, file)
  const limit = table(data.limit, file, "limit")
  keys(limit, ["context", "output", "input"], file, "limit")
  const context = positiveInteger(limit.context, file, "limit.context")
  const output = positiveInteger(limit.output, file, "limit.output")
  if (output > context) fail(file, "limit.output", "must not exceed limit.context")
  if (limit.input !== undefined) positiveInteger(limit.input, file, "limit.input")
  const media = table(data.modalities, file, "modalities")
  keys(media, ["input", "output"], file, "modalities")
  const inputModalities = modalities(media.input, file, "modalities.input")
  const outputModalities = modalities(media.output, file, "modalities.output")
  optionalMetadata(data, file)
  return { id, name, family, releaseDate, temperature, toolCall, inputModalities, outputModalities, context, output, efforts: options }
}

/** Validate models.dev model files for bundling. */
export function validateKiroModelEntries(files: readonly KiroModelFile[]): readonly BundledKiroModel[] {
  const entries = files.filter(({ fileName }) => !fileName.startsWith(".") && fileName.endsWith(".toml"))
  if (entries.length === 0) fail("<directory>", "files", "must contain at least one TOML file")
  const ids = new Map<string, string>()
  for (const { fileName } of entries) {
    const id = fileName.slice(0, -5)
    const previous = ids.get(id.toLowerCase())
    if (previous !== undefined) fail(fileName, "id", `duplicates ${previous} (case-insensitive)`)
    ids.set(id.toLowerCase(), fileName)
  }
  // Sort ids, not filenames: "claude-opus-5" must precede "claude-opus-5.5".
  return entries.map((entry) => {
    const id = entry.fileName.slice(0, -5)
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(id)) fail(entry.fileName, "id", "has an invalid file name; use lowercase letters, digits, dots, underscores or hyphens")
    return model(entry, id)
  }).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

/** Load model files for build-time bundling. */
export function loadKiroModels(dir: string): readonly BundledKiroModel[] {
  const directory = resolve(dir)
  let files: Dirent[]
  try {
    files = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    throw new Error(`[kiro-models] ${directory}: files cannot be read: ${error instanceof Error ? error.message : String(error)}`)
  }
  const entries = files.filter((file) => file.isFile() && !file.name.startsWith(".") && file.name.endsWith(".toml"))
  if (entries.length === 0) throw new Error(`[kiro-models] ${directory}: files must contain at least one TOML file`)
  return validateKiroModelEntries(entries.map(({ name: fileName }) => {
    try {
      return { fileName, text: readFileSync(join(dir, fileName), "utf8") }
    } catch (error) {
      fail(fileName, "content", `cannot be read: ${error instanceof Error ? error.message : String(error)}`)
    }
  }))
}
