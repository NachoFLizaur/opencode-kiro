import { readFileSync } from "node:fs"
import { expect, test } from "vitest"
import { engineNotice } from "../src/tui/engine"

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8")
const normalize = (text: string) => text.replace(/\s+/g, " ")

test("README explains the previous engine once in the engine option section", () => {
  const sentence = "v2 is Kiro's previous engine, which no longer receives new features. The SDK keeps it as a fallback for kiro-cli installations that cannot run v3."
  const text = normalize(read("README.md"))
  expect(text.split(sentence)).toHaveLength(2)
  expect(text.slice(text.indexOf("### Engines"), text.indexOf("### Slow responses"))).toContain(sentence)
  expect(normalize(read("docs/COMPATIBILITY.md"))).not.toContain(sentence)
})

test("no README example combines the engine option with a release that lacks it", () => {
  const examples = (read("README.md").match(/```json[\s\S]*?```/g) ?? []).filter((block) => block.includes('"engine"'))
  expect(examples).not.toHaveLength(0)
  for (const example of examples) expect(example).not.toContain("0.5.2")
})

test.each(["README.md", "docs/COMPATIBILITY.md"])("%s pins default, refusal, display and the required SDK release", (path) => {
  const text = normalize(read(path))
  expect(text).toMatch(/SDK default: v3|SDK default: v3 with automatic v2 fallback/)
  expect(text).toMatch(/once per process|one warning per process/)
  expect(text).toMatch(/never switches engines mid-conversation|never mid-conversation/)
  expect(text).toMatch(/explicit v3 never silently falls back|explicit v3 refuses with the named cause/i)
  expect(text).toContain("Compatibility refusals and agent-mode policy errors are not retried")
  expect(text).toContain("SDK 4.0.0")
  expect(text).not.toContain("3.3.2")
  expect(text).toContain("getClient().getEngineStatus()")
  expect(text).toContain("onToolCallCancelled()")
  expect(text).toMatch(/5 seconds|5-second/)
  expect(text).toMatch(/10 seconds|10-second/)
  expect(text).toContain("not a permanent status line or a transcript message")
  expect(text).toContain("server log")
  expect(text).toMatch(/per-call stop/)
  expect(text).toContain("1024")
  expect(text).toContain("abort signal")
})

test("the SDK dependency remains exactly pinned and synchronized with the lockfile", () => {
  const pkg = JSON.parse(read("package.json"))
  const lock = JSON.parse(read("package-lock.json"))
  const pin = pkg.dependencies["kiro-acp-ai-provider"]
  expect(pin).toBe("4.0.0")
  expect(pin).toMatch(/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/)
  expect(lock.packages[""].dependencies["kiro-acp-ai-provider"]).toBe(pin)
  expect(lock.packages["node_modules/kiro-acp-ai-provider"].version).toBe(pin)
  expect(JSON.parse(read("node_modules/kiro-acp-ai-provider/package.json")).version).toBe(pin)
  expect(pkg.scripts.typecheck).toBe("tsc --noEmit")
  expect(pkg.scripts.test).toBe("vitest run")
  expect(pkg.scripts.build).toBe("tsup")
})

test.each([
  { engine: "v3", selection: "default", ready: true },
  { engine: "v2", selection: "default", ready: true, fallbackReason: "<cause>" },
])("README toast examples are produced by the real renderer: %j", (status) => {
  const notice = engineNotice(status)
  expect(notice).toBeDefined()
  expect(normalize(read("README.md"))).toContain(notice!.message)
})
