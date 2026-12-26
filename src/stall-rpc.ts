const empty = { type: "object", additionalProperties: false } as const

const stalls = {
  type: "object",
  properties: {
    stalls: {
      type: "array",
      items: {
        type: "object",
        properties: { id: { type: "string" }, sessionID: { type: "string" }, notice: { type: "string" } },
        required: ["id", "sessionID", "notice"],
        additionalProperties: false,
      },
    },
  },
  required: ["stalls"],
  additionalProperties: false,
} as const

/** Open stalls of one location, oldest first; a TUI calls `shown` for each stall it shows. */
export const STALL_RPC = {
  id: "kiro.stall",
  methods: {
    status: { input: empty, output: stalls },
    shown: {
      input: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
      output: empty,
    },
  },
  events: { changed: { schema: stalls } },
} as const
