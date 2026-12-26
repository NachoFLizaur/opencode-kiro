// stall line for the `session.composer.top` slot: one muted row above the prompt, cut off
// instead of wrapped. Presentation only, built with @opentui/solid's universal-renderer calls
// like the credits views.
import { createElement, insert, insertNode, setProp, type DomNode } from "@opentui/solid"
import { createMemo } from "solid-js"
import type { CreditThemeTokens } from "./credits-box-view.js"

/** Build the accessor of the stall line: a row while there is a notice, otherwise nothing. */
export function createStallView(
  notice: () => string | undefined,
  tokens: () => CreditThemeTokens | undefined,
): () => DomNode | null {
  const current = createMemo(notice)
  const visible = createMemo(() => current() !== undefined)
  // The renderer destroys removed nodes, so each appearance needs a new one.
  return () => {
    if (!visible()) return null
    const row = createElement("box")
    setProp(row, "height", 1)
    setProp(row, "flexShrink", 0)
    setProp(row, "paddingLeft", 3)
    setProp(row, "paddingRight", 2)
    const line = createElement("text")
    setProp(line, "height", 1)
    setProp(line, "wrapMode", "none")
    setProp(line, "truncate", true)
    const fg = tokens()?.subdued
    if (fg !== undefined) setProp(line, "fg", fg)
    insert(line, () => current() ?? "")
    insertNode(row, line)
    return row
  }
}
