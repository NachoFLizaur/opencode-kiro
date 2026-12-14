const status = {
  type: "object",
  properties: { waiting: { type: "boolean" } },
  required: ["waiting"],
  additionalProperties: false,
} as const

export const STARTUP_RPC = {
  id: "kiro.startup",
  methods: { status: { input: { type: "object", additionalProperties: false }, output: status } },
  events: { changed: { schema: status } },
} as const
