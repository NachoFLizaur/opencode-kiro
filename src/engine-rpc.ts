const status = {
  type: "object",
  properties: {
    engine: { type: "string", enum: ["v2", "v3"] },
    selection: { type: "string", enum: ["default", "explicit"] },
    ready: { const: true },
    fallbackReason: { type: "string" },
  },
  required: ["engine", "selection", "ready"],
  additionalProperties: false,
} as const

/** Read-only engine status and notices, independent of integration/provider registration. */
export const ENGINE_RPC = {
  id: "kiro.engine",
  methods: {
    status: {
      input: { type: "object", additionalProperties: false },
      output: { anyOf: [status, { type: "null" }] },
    },
  },
  events: { changed: { schema: status } },
} as const
