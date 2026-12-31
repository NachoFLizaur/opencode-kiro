# Changelog

All notable changes to `opencode-kiro` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
the project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The `0.6.x` stable line targets **OpenCode 2 stable** with a tested reference
host per release; later releases are not guaranteed to work. It is published to npm
`latest` from `main`. It does not work with OpenCode v1; v1 users should pin
`opencode-kiro@0.4.0`.
Current pins: [docs/COMPATIBILITY.md](./docs/COMPATIBILITY.md).

## [0.6.4] - 2026-12-31

Deletes Kiro sessions together with their chats and moves `kiro-acp-ai-provider` to `4.2.2`.
Same tested host as 0.6.3, OpenCode 2.6.7 with kiro-cli 3.14.0; it also works on OpenCode
2.7.0. This release is published to npm `latest` from `main`. OpenCode v1 users should stay
on `opencode-kiro@0.4.0`.

### Compatibility

| Item | Value |
|---|---|
| Tested OpenCode commit (`v2.6.7` tag) | `e78283a2217c8c7501c5b45a4687ab1781f8e8c2` |
| Package version | `0.6.4` |

| Package | Pinned version | Where |
|---|---|---|
| `@opencode/plugin` | `2.0.20` | devDependencies (exact; types and tests only); no peer dependency |
| `@opentui/solid` | `0.9.19` | devDependencies (exact); optional peer `*`; bundler-external, never bundled |
| `solid-js` | `1.9.21` | devDependencies (exact); optional peer `*`; bundler-external, never bundled |
| `kiro-acp-ai-provider` | `4.2.2` | dependencies (exact; moved from `4.2.1`) |

Targets OpenCode 2 stable, with `@opencode/cli@2.6.7` as the reference host; later
releases are not guaranteed to work. Pin the install to `opencode-kiro@0.6.4`.

### Added

- Deleting a chat in OpenCode also deletes its Kiro sessions, including those of its
  subagents. Archived chats keep them. Some sessions go only after Kiro's next start, and a
  session stays if something else may still use it.

### Changed

- On Kiro's v3 engine, temporary sessions, such as those for chat titles, are usually deleted
  right after use.

## [0.6.3] - 2026-12-29

Adds the login with a Kiro API key and moves `kiro-acp-ai-provider` to `4.2.1`. Same tested
host as 0.6.2, OpenCode 2.6.7 with kiro-cli 3.14.0. This release is published to npm
`latest` from `main`. OpenCode v1 users should stay on `opencode-kiro@0.4.0`.

### Compatibility

| Item | Value |
|---|---|
| Tested OpenCode commit (`v2.6.7` tag) | `e78283a2217c8c7501c5b45a4687ab1781f8e8c2` |
| Package version | `0.6.3` |

| Package | Pinned version | Where |
|---|---|---|
| `@opencode/plugin` | `2.0.20` | devDependencies (exact; types and tests only); no peer dependency |
| `@opentui/solid` | `0.9.19` | devDependencies (exact); optional peer `*`; bundler-external, never bundled |
| `solid-js` | `1.9.21` | devDependencies (exact); optional peer `*`; bundler-external, never bundled |
| `kiro-acp-ai-provider` | `4.2.1` | dependencies (exact; moved from `4.2.0`) |

Targets OpenCode 2 stable, with `@opencode/cli@2.6.7` as the reference host; later
releases are not guaranteed to work. Pin the install to `opencode-kiro@0.6.3`.

### Added

- **Kiro API keys.** Paste a key under "API key" when you connect Kiro, or set
  `KIRO_API_KEY`. The connection that is active in OpenCode decides which account answers.
  On macOS and Linux you don't have to log out of kiro-cli.

### Changed

- A "Kiro CLI Login" connection no longer uses `KIRO_API_KEY`. If you connected with only
  the variable set, remove that connection once with `opencode auth logout`.

### Fixed

- After you reopen a session, the credits are the total of the whole session. They only
  counted the newest messages.
- The credits no longer stay blank after an undo to an older message.
- On Kiro's v2 engine, going back to the default variant returns to Kiro's default effort.
  After a restart, an earlier level can still stay.
- A logout in one project no longer removes a Kiro login that works in another one that is
  open in the same OpenCode server.

### Security

- Shell commands and local MCP servers in OpenCode no longer get `KIRO_API_KEY`. If an MCP
  server needs it, set it in that server's `environment`. This is not isolation: programs that
  run as your user can still read the key.

## [0.6.2] - 2026-12-26

Adds Claude Sonnet 5.6, and moves the stall notice out of the chat and
`kiro-acp-ai-provider` to `4.2.0`. Same tested host as 0.6.1, OpenCode 2.6.7, now with
kiro-cli 3.14.0. This release is published to npm `latest` from `main`. OpenCode v1 users
should stay on `opencode-kiro@0.4.0`.

### Compatibility

| Item | Value |
|---|---|
| Tested OpenCode commit (`v2.6.7` tag) | `e78283a2217c8c7501c5b45a4687ab1781f8e8c2` |
| Package version | `0.6.2` |

| Package | Pinned version | Where |
|---|---|---|
| `@opencode/plugin` | `2.0.20` | devDependencies (exact; types and tests only); no peer dependency |
| `@opentui/solid` | `0.9.19` | devDependencies (exact; moved from `0.5.12`); optional peer `*`; bundler-external, never bundled |
| `solid-js` | `1.9.21` | devDependencies (exact; moved from `1.9.12`); optional peer `*`; bundler-external, never bundled |
| `kiro-acp-ai-provider` | `4.2.0` | dependencies (exact; moved from `4.1.0`) |

Targets OpenCode 2 stable, with `@opencode/cli@2.6.7` as the reference host; later
releases are not guaranteed to work. Pin the install to `opencode-kiro@0.6.2`.

### Added

- Claude Sonnet 5.6 is bundled, with image and PDF input (PDFs on Kiro's v3 engine) and
  effort levels from `low` to `max`. Kiro lists it as experimental. Whether your account
  has it depends on your plan, your region and, in an organization, your admin.

### Changed

- The stall notice is one line above the prompt in the TUI and is no longer stored in the
  chat (#9). Clients without the TUI still get it as a reasoning block.
- If your config has `"live": "reasoning"`, for example from the earlier README, remove it to
  get the line.
- OpenTUI and Solid are no longer installed with the plugin, because OpenCode provides both.
  An install is now 4 packages instead of 106.
- With a `name@file:` tarball entry in `plugins`, the TUI half no longer loads. Use a normal
  install or the `dist/` directory of a repo clone.

### Fixed

- When a tool returns an image or a PDF, the credits include the request before it. They were
  too low.
- If Kiro's v2 engine reports no credits for a turn, the TUI no longer shows those of the turn
  before.
- The docs named OpenCode 2.0 as the oldest version. The plugin needs 2.0.4 or later.

### Security

- `npm audit` reports nothing for an install of the plugin. The earlier reports were about
  packages that OpenTUI and Solid brought in and that OpenCode didn't load.

## [0.6.1] - 2026-12-26

Adds PDF input and moves `kiro-acp-ai-provider` to `4.1.0`. Same tested host as 0.6.0,
OpenCode 2.6.7, with kiro-cli 3.13.0. This release is published to npm `latest` from `main`.
OpenCode v1 users should stay on `opencode-kiro@0.4.0`.

### Compatibility

| Item | Value |
|---|---|
| Tested OpenCode commit (`v2.6.7` tag) | `e78283a2217c8c7501c5b45a4687ab1781f8e8c2` |
| Package version | `0.6.1` |

| Package | Pinned version | Where |
|---|---|---|
| `@opencode/plugin` | `2.0.20` | devDependencies (exact; types and tests only); no peer dependency |
| `@opentui/solid` | `0.5.12` | dependencies (exact; bundler-external, never bundled) |
| `solid-js` | `1.9.12` | dependencies (exact; bundler-external, never bundled) |
| `kiro-acp-ai-provider` | `4.1.0` | dependencies (exact; moved from `4.0.1`) |

Targets OpenCode 2 stable, with `@opencode/cli@2.6.7` as the reference host; later
releases are not guaranteed to work. Pin the install to `opencode-kiro@0.6.1`.

### Added

- **PDF input.** Attach a PDF, or let a tool open one. It works with the bundled Claude and
  GPT models and Grok 4.7, on Kiro's v3 engine. Limits are in the README.

### Changed

- The stall notice appears when Kiro reports a problem, otherwise after 300 seconds instead
  of 10. If your config has `"afterMs": 10000`, remove it (#9).

## [0.6.0] - 2026-12-23

Moves `kiro-acp-ai-provider` to `4.0.1`, which runs Kiro's v3 engine by default, and is
tested on OpenCode 2.6.7 with kiro-cli 3.13.0. This release is published to npm `latest`
from `main`. OpenCode v1 users should stay on `opencode-kiro@0.4.0`.

### Compatibility

| Item | Value |
|---|---|
| Tested OpenCode commit (`v2.6.7` tag) | `e78283a2217c8c7501c5b45a4687ab1781f8e8c2` |
| Package version | `0.6.0` |

| Package | Pinned version | Where |
|---|---|---|
| `@opencode/plugin` | `2.0.20` | devDependencies (exact; types and tests only); no peer dependency |
| `@opentui/solid` | `0.5.12` | dependencies (exact; bundler-external, never bundled) |
| `solid-js` | `1.9.12` | dependencies (exact; bundler-external, never bundled) |
| `kiro-acp-ai-provider` | `4.0.1` | dependencies (exact; moved from `3.3.2`) |

Targets OpenCode 2 stable, with `@opencode/cli@2.6.7` as the reference host; later
releases are not guaranteed to work. Pin the install to `opencode-kiro@0.6.0`.

### Added

- **Interrupting stops Kiro.** Interrupting a session in OpenCode 2.0.21 or later also
  stops its Kiro turn. A message stopped while Kiro is starting is not sent. When Kiro
  cancels a running tool call or `mcpTimeout` expires, the OpenCode run is interrupted.
- **`engine` option.** Choose Kiro's `"v2"` or `"v3"` engine. Without it, v3 is used,
  with automatic fallback to v2. The active engine is shown in the server log and in a
  TUI toast.
- **28 bundled models.** Kiro's models are available at startup, before kiro-cli answers
  and without a models.dev catalogue. The list for your account then replaces them.
- **The first message waits for Kiro.** Messages sent during startup wait up to 60 seconds,
  plus up to 5 seconds for a last account check, instead of failing. The TUI shows
  `Kiro is starting…`.

### Changed

- **Kiro no longer loads the project's `.kiro` configuration**: steering, skills, agents,
  `mcp.json` and hooks. Put project instructions in `AGENTS.md` or OpenCode's
  `instructions` setting. Kiro's agent file is no longer written to `.kiro/agents`.
- `engine` and `agent` are read only from the plugin options. Values in the Kiro provider
  or model settings are ignored.
- kiro-cli is found only in absolute `PATH` entries, not in the project or its
  `node_modules/.bin`.
- A `contextWindows` entry in the Kiro provider or model settings now wins over the
  model's own context window.
- A `kiro` entry in a local model catalogue is replaced by the bundled models; its
  provider settings are kept.
- The plugin no longer passes `trustAllTools`.
- Selecting another Kiro connection in OpenCode drops the model list at once and rejects
  messages that are still waiting. It does not change the account kiro-cli is logged in to.

### Fixed

- The first message after a start no longer fails with "Model unavailable" (#11), and
  `opencode run --model kiro/<model>` works.
- After a compaction, Kiro gets the summary and the conversation goes on (#10).
- OpenCode's Plan mode instructions reach Kiro (#8). OpenCode still allows shell commands
  in Plan mode.
- The stall notice mentions an overloaded model only when kiro-cli's log does, and that log
  is now also found on Linux (#9).
- A missing kiro-cli, a logout or an engine that cannot run fails the message at once with
  its cause. The next message checks again, so a login in a terminal is enough.
- OpenCode no longer retries Kiro errors that another attempt cannot fix, such as a
  missing kiro-cli or an unknown model ID.
- Token counts of bundled models use Kiro's real context window, also when OpenCode or your
  config sets a lower limit.
- Logins and logouts are noticed again after OpenCode's event stream was interrupted.
- The TUI shows Kiro credits again on OpenCode 2.1.0 and later.

### Thanks

- @arkad-cm: reporting the failing first message (#11)
- @WikDra: reporting the lost compaction summary (#10)
- @nypyp: the detailed report on the stall notice (#9)
- @anat0lius: reporting the Plan mode problem (#8)

## [0.5.2] - 2026-10-16

Patch release that moves `kiro-acp-ai-provider` to `3.3.2` and fixes empty console
windows on Windows. Same tested host as 0.5.1, OpenCode 2.0.29. This release is
published to npm `latest` from `main`.
OpenCode v1 users should stay on `opencode-kiro@0.4.0`.

### Compatibility

| Item | Value |
|---|---|
| Tested OpenCode commit (`v2.0.29` tag) | `042d0832f5f3a73eaa039a58a7d565776f6d4290` |
| Package version | `0.5.2` |

| Package | Pinned version | Where |
|---|---|---|
| `@opencode/plugin` | `2.0.20` | devDependencies (exact; types and tests only); no peer dependency |
| `@opentui/solid` | `0.5.12` | dependencies (exact; bundler-external, never bundled) |
| `solid-js` | `1.9.12` | dependencies (exact; bundler-external, never bundled) |
| `kiro-acp-ai-provider` | `3.3.2` | dependencies (exact; moved from `3.3.1`) |

Targets OpenCode 2 stable 2.0.x, with `@opencode/cli@2.0.29` as the reference host;
later releases are not guaranteed to work. Pin the install to `opencode-kiro@0.5.2`.

### Fixed

- **No empty console windows on Windows.** When OpenCode runs in its background
  service (the default for the TUI and Desktop), Kiro no longer opens empty console
  windows on connect, before prompts or during login. The plugin's `kiro-cli login`
  now starts with a hidden console, and `kiro-acp-ai-provider` 3.3.2 does the same
  for the kiro-cli processes it starts. Browser login works as before.

## [0.5.1] - 2026-10-15

Patch release that moves `kiro-acp-ai-provider` to `3.3.1`, tested on OpenCode 2.0.29.
No plugin code changes. This release is published to npm `latest` from `main`.
OpenCode v1 users should stay on `opencode-kiro@0.4.0`.

### Compatibility

| Item | Value |
|---|---|
| Tested OpenCode commit (`v2.0.29` tag) | `042d0832f5f3a73eaa039a58a7d565776f6d4290` |
| Package version | `0.5.1` |

| Package | Pinned version | Where |
|---|---|---|
| `@opencode/plugin` | `2.0.20` | devDependencies (exact; types and tests only); no peer dependency |
| `@opentui/solid` | `0.5.12` | dependencies (exact; bundler-external, never bundled) |
| `solid-js` | `1.9.12` | dependencies (exact; bundler-external, never bundled) |
| `kiro-acp-ai-provider` | `3.3.1` | dependencies (exact; moved from `3.3.0`) |

Targets OpenCode 2 stable 2.0.x, with `@opencode/cli@2.0.29` as the reference host;
later releases are not guaranteed to work. Pin the install to `opencode-kiro@0.5.1`.

### Fixed

- **System prompt sent once per Kiro session.** The system prompt is sent once
  per Kiro session instead of with every prompt, so each turn no longer adds
  another copy (about 4.5k tokens with OpenCode) to the session's history. It is
  sent again when it changes, after Kiro compacts or clears the session, after
  kiro-cli restarts, after a cancelled or failed send, and on every prompt at or
  above 70% context usage.
- **No shutdown hang on Bun 1.4.** Stopping the provider no longer hangs when an
  IPC tool-bridge connection is still open.

### Changed

- **Agent prompt wording.** The Kiro agent prompt written by
  `kiro-acp-ai-provider` now tells the model that OpenCode's earlier instructions
  stay in force until newer ones arrive, to match the once-per-session delivery
  above. If you override it with an `agentPrompt` provider setting, remove any
  wording that says instructions come with each request. `agentPrompt` is not a
  plugin option; the plugin ignores it in `plugins[].options`.

### Known limitations

- If Kiro compacts during a long tool loop below 70% context usage, OpenCode's
  instructions can be missing for the rest of that turn; they are sent again with
  the next prompt.
- The limitations listed under [0.5.0-beta.7](#050-beta7---2026-10-01) still apply,
  including context loss in conversations without tools and after compaction.

## [0.5.0] - 2026-10-11

First stable OpenCode 2 release, with the same code as `0.5.0-beta.7`, tested on
OpenCode 2.0.26. This release is published to npm `latest` from `main`.
OpenCode v1 users should stay on `opencode-kiro@0.4.0`.

### Compatibility

| Item | Value |
|---|---|
| Tested OpenCode commit (`v2.0.26` tag) | `9b4ec5714d481559990db0a816d5dec19541a814` |
| Package version | `0.5.0` |

| Package | Pinned version | Where |
|---|---|---|
| `@opencode/plugin` | `2.0.20` | devDependencies (exact; types and tests only); no peer dependency |
| `@opentui/solid` | `0.5.12` | dependencies (exact; bundler-external, never bundled) |
| `solid-js` | `1.9.12` | dependencies (exact; bundler-external, never bundled) |
| `kiro-acp-ai-provider` | `3.3.0` | dependencies (exact) |

Targets OpenCode 2 stable 2.0.x, with `@opencode/cli@2.0.26` as the reference host;
later releases are not guaranteed to work. Pin the install to `opencode-kiro@0.5.0`.

### Fixed

- **Docs: host updates and plugin cache paths.** The host checks unpinned specs
  (bare, tag or range) for newer versions in the background and marks them outdated;
  it installs an update only when you trigger one (or after the cache is cleared).
  An exact version is never re-resolved, keeping installs reproducible. OpenCode 2
  caches npm plugins under
  `${XDG_CACHE_HOME:-$HOME/.cache}/opencode/npm/<name>@<spec>/<generation>/`, with the
  installed package in that generation's `node_modules/<name>`. Cache-clear and
  verification commands now use this location and include server restart guidance.

### Known limitations

The limitations listed under [0.5.0-beta.7](#050-beta7---2026-10-01) still apply,
including context loss in conversations without tools and after compaction.

## [0.5.0-beta.7] - 2026-10-01

### Compatibility

| Item | Value |
|---|---|
| Tested OpenCode commit (`v2.0.20` tag) | `84c9be93a56304a108f1a22df0c5d62c26d5b6ca` |
| Package version | `0.5.0-beta.7` |

| Package | Pinned version | Where |
|---|---|---|
| `@opencode/plugin` | `2.0.20` | devDependencies (exact; types and tests only); no peer dependency, tested on 2.0.20 |
| `@opentui/solid` | `0.5.12` | dependencies (exact; satisfies the `>=0.5.12` peer floor; bundler-external, never bundled) |
| `solid-js` | `1.9.12` | dependencies (exact; `@opentui/solid@0.5.12` peers this exactly; bundler-external, never bundled; unchanged) |
| `kiro-acp-ai-provider` | `3.3.0` | dependencies (exact; moved from `3.2.0`) |

Requires kiro-acp-ai-provider 3.3.0.

Pin your install spec too: the host background-auto-refreshes unpinned npm plugin
packages, so a bare `"opencode-kiro"` `plugins` entry can silently move you off the
tested build. Use the exact `opencode-kiro@0.5.0-beta.7` spec.

### Added

- **Logout detection and a reconnect dialog.** On a Kiro turn, the plugin checks
  kiro-cli's login state. The first definitive logged-out result shows a TUI confirm
  dialog titled "Kiro CLI is logged out" with the message "Reconnect now?". Confirming
  removes the stored Kiro connection and opens the connect dialog. Cancelling or
  dismissing does nothing immediately, but a follow-up check about 6 seconds after
  the first logged-out result removes the stale connection automatically if it
  confirms the logout. Kiro models then disappear until you reconnect through
  `/connect`. The dialog is shown once per logout, not on every turn.
- **Retry safety net for logged-out turns.** A turn that fails with kiro-cli's
  not-logged-in error is not retried. Reconnect before sending again; other errors
  keep their existing retry behavior.
- **Reason in the stall notice's closing line.** When kiro-cli logged an error during
  the turn and a short reason can be derived, the notice closes with
  `output resumed after Ns (ModelOverloaded)` or
  `turn ended after Ns without further output (ModelOverloaded)`. Without a reason,
  the closing line keeps its duration-only wording, with no parentheses.

### Changed

- **Stable OpenCode 2 host.** Beta.7 targets OpenCode 2 stable 2.0.x and is tested on
  2.0.20 (reference host `@opencode/cli@2.0.20`); later releases are not guaranteed
  to work. `@opencode/plugin@2.0.20` replaces the former plugin package scope and
  remains an exact development pin for types and tests only. The tested host SHA
  is recorded above.
- **No peer dependency.** The `@opencode/plugin` peer declaration was removed before
  release: the host supplies the plugin API at runtime and never checks the range,
  and the declaration only made npm install an unused copy of the plugin API (and
  its dependencies) next to the plugin.
- **Discovery uses the provider domain.** Registration and reload now use
  `provider.transform` / `provider.reload`, with mutations through the provider
  editor and its `models.update/remove` methods. The removed catalog domain is no
  longer used; intersection, fallback self-registration, efforts, fail-open behavior,
  generation guards, timeout and retries are unchanged. No model transform or older
  host compatibility shim is added.
- **TUI discovery uses the `./tui` export.** The server definition no longer has a
  `tui: true` property. The single `plugins` entry still loads both halves, and
  `-kiro` still disables both.
- **OpenTUI moves to `0.5.12`.** `solid-js` remains exactly `1.9.12`; both stay external
  to the bundle.
- **Host theme tokens.** The credits box and chip read the host's `text.base` and
  `text.muted` theme tokens. Older token names are not read.
- **Credential removal is location-less.** The logout watcher sends only
  `{ credentialID }`; episode tracking and integration sync/list remain scoped by
  TUI location.
- **Session context uses the new input shape.** The callback accepts
  `{ sessionID, agent, model, system, messages, tools, options }` without changing
  logout detection or retry decisions.
- **Options are honored for configured local plugins too.** Both npm specs and
  local directory specs receive `plugins[].options`; bundled or built-in loads
  receive `{}` and use the defaults.
- **`live: "off"` now means no stall UX in the TUI.** It hides the transcript notice
  and there is no footer/box stall line. Stall metadata is still emitted for other
  consumers; `afterMs: 0` still disables stall detection entirely.
- **The stall summary moved into the notice.** Its closing line carries the duration
  and available reason instead of repeating that information in the sidebar credits
  box and footer credits chip. Both credits surfaces now show credits only.

### Removed

- The footer/box `last turn stalled` line and rendering of stall `status` in the TUI
  credits surfaces. Credit totals and live credit updates are unchanged.

### Fixed

- **A stale "last turn stalled" warning no longer lingers after later turns.** The
  sidebar box and footer chip could keep showing an old stall after a later turn
  completed without one. The warning is now confined to the affected turn's notice
  in the transcript instead of remaining beside the current credits total.

### Upgrading from beta.5

Upgrade the host to OpenCode 2.0.20 first, then restart it; check that
`opencode2 --version` (or your host executable) reports v2.0.20.

**Upgrade the host first.** Use OpenCode 2 stable `@opencode/cli@2.0.20`, the reference
host for beta.7. Beta.7 targets 2.0.x and is tested on 2.0.20; later releases are
not guaranteed to work. No peer dependency is declared because the host supplies
the plugin API at runtime. Older hosts, including the former-scope CLI build
`0.0.0-beta-19271`, are **not supported by beta.7**; use `opencode-kiro@0.5.0-beta.5`
there.

OpenTUI 0.5.12 (`@opentui/core`, pulled in by the OpenCode 2.0.20 host floor)
declares `node >=26.4.0`, so an install with `engine-strict` enabled refuses older
Node versions even though the plugin itself declares `>=20`.

Then update the pinned plugin to `opencode-kiro@0.5.0-beta.7` and restart OpenCode.
Existing options and connections carry over. If Kiro shows as
connected after `kiro-cli logout`, the next Kiro turn now offers to reconnect once
the login check detects the logout (subject to the 60-second window below). If you
use `stall: { live: "off" }`, no stall UI is shown; use `live: "reasoning"` to see the
notice when thinking is shown.

### Documentation

- Local development now uses the absolute built `dist/` directory as the plugin
  source, with both server and TUI entrypoints; `name@file:` is not required.
  The colon-path TUI caveat applies to `name@file:` tarball installs only.
- The host generates variants through the package-keyed protocol map in
  `packages/core/src/variant.ts`, with no Kiro or generic `aisdk:` entry. Runtime
  effort enrichment remains the plugin's responsibility.

### Known limitations

- Conversations that run without tools (for example an agent with all tools disabled)
  can lose earlier context after the first turn, because OpenCode's title request
  and the main turn can end up sharing one Kiro session. This is a known,
  pre-existing issue with a fix planned for a later release.
- Compaction completes, but the Kiro session may not receive the earlier conversation
  or the compaction summary, so the following turns can miss context. This is a
  known, pre-existing issue with a fix planned for a later release.
- **Detection runs on a Kiro turn, not at model selection.** Selecting a Kiro model
  alone does not check whether kiro-cli is still logged in.
- **Authenticated checks are cached for 60 seconds per project location.** A turn
  within that window does not run a fresh check; a logout is noticed on the next Kiro
  turn after the window expires, not automatically when the 60 seconds elapse.
- **Inconclusive checks leave the connection in place.** If kiro-cli is unreachable
  or times out, the plugin does not treat that as a logout. An inconclusive follow-up
  is tried once more about 6 seconds later; if that is also inconclusive, the stale
  connection stays unless you confirm the dialog or a later turn's check confirms
  the logout. Cancelling the dialog defers reconnecting, not removal once logout is
  confirmed.
- **The stall notice is visible only when thinking is shown.** Its reason is
  best-effort and omitted when kiro-cli's log is unreadable or has no recognizable
  reason. There is no fallback stall line in the credits surfaces.

## [0.5.0-beta.5] - 2026-09-04

Supersedes 0.5.0-beta.4 at the same tested OpenCode commit. This release makes model
discovery resilient to a slow or failing kiro-cli, and makes a stalled turn visible
instead of leaving a spinner with nothing behind it. No re-login is needed.

### Compatibility

| Item | Value |
|---|---|
| Tested OpenCode commit (`upstream/v2` head, 2026-08-29) | `8ba434b5973856b2f32b8cd3543e154b25c413e6` |
| Package version | `0.5.0-beta.5` |

| Package | Pinned version | Where |
|---|---|---|
| `@opencode-ai/plugin` | `0.0.0-dev-18686` | devDependencies + peerDependencies (exact; the dev channel is the live v2 channel, pinned by exact version string, never by dist-tag; unchanged from beta.4) |
| `@opentui/solid` | `0.5.9` | dependencies (exact; sole published version satisfying the `>=0.5.9` peer floor; bundler-external, never bundled; unchanged) |
| `solid-js` | `1.9.12` | dependencies (exact; `@opentui/solid@0.5.9` peers this exactly; bundler-external, never bundled; unchanged) |
| `kiro-acp-ai-provider` | `3.2.0` | dependencies (exact; moved from `3.1.0`) |

Requires kiro-acp-ai-provider 3.2.0.

Pin your install spec too: the host background-auto-refreshes unpinned npm plugin
packages, so a bare `"opencode-kiro"` `plugins` entry can silently move you off the
tested build. Use the exact `opencode-kiro@0.5.0-beta.5` spec.

### Added

- **Stall notice for turns with no model output.** When the Kiro backend is
  overloaded, kiro-cli retries on its own and the turn shows nothing for a while. By
  default, after 10 seconds without output a short reasoning block now appears in the
  transcript (along the lines of "Kiro: no output for 10s - the model may be overloaded
  and kiro-cli is retrying."), refreshes every further 10 seconds of silence, and
  closes with "output resumed after Ns" when output arrives, or "turn ended after Ns
  without further output" if the turn ends first. The block is separate from
  the model's own reasoning and text; the answer is unaffected. Like any reasoning
  block, the TUI shows it **collapsed by default (click to expand)**, and only when
  thinking is shown (`session.thinking: "show"` in `cli.json`).
- **Stall summary in the credits surfaces.** After a stalled turn ends, the sidebar
  credits box and the footer credits chip add one line, `last turn stalled Ns (Reason)`,
  for as long as the last completed turn is the one that stalled. The reason (for
  example `ModelOverloaded`) is taken, best-effort, from the last error kiro-cli wrote
  to its own log during the turn; without one the line shows the duration alone.
- **Plugin option `stall`.** `stall: { afterMs, live }` in the object form of the
  `plugins` entry: `afterMs` (default `10000`) is the silence threshold in
  milliseconds and `0` disables the feature entirely; `live` is `"reasoning"`
  (default; live transcript block) or `"off"` (summary line only). Each member is
  validated on its own; invalid members are dropped and the defaults apply. Like the
  other options it is honored for npm-installed plugins only.
- **Discovery diagnostics.** A model-discovery probe that fails or times out is now
  reported on the server's stderr with an `[opencode-kiro]` prefix, including the
  attempt count and the next step (retry delay or giving up). The lines are visible in
  `opencode serve` output or, from the TUI, with `OPENCODE_PRINT_LOGS=1`. Previously a
  failed discovery was silent.

### Changed

- **Discovery probes time out and retry.** A `listModels()` probe that gets no answer
  from kiro-cli within 60 seconds is treated as failed. A failed or timed-out probe is
  retried after 5, 20, and 60 seconds while Kiro stays connected; the chain stops on
  logout, on a newer discovery, on cleanup, or after the last retry, until the next
  login or credential change starts a fresh one. Discovery remains fail-open: the
  catalog is left unchanged while no result is available.
- **One discovery probe per login.** The host emits several credential events for a
  single login; they now coalesce onto one in-flight probe per project location
  instead of running a probe per event.

### Fixed

- **A failed startup discovery no longer leaves the provider without effort variants
  until restart.** When the initial probe failed or hung, beta.4 kept the catalog
  without Kiro's runtime model list and reasoning-effort variants until opencode was
  restarted or a credential changed; the probe is now retried automatically.
- **Abandoned probes cannot overwrite the catalog.** A probe that is still running
  after its deadline, a logout, or a newer discovery is discarded when it finally
  completes; only the result of the current probe is applied.

### Upgrading from beta.4

Change the `plugins` entry `opencode-kiro@0.5.0-beta.4` to `opencode-kiro@0.5.0-beta.5`
and restart opencode. No new config keys are required (the `stall` option is
optional), no `cli.json` or `tui.json` entry, no re-login (credentials are host-owned
and carry over). The tested OpenCode commit did not move.

### Known limitations

New in this release:

1. **A stalled turn that ends without any text or reasoning carries no summary.** The
   stall status rides the turn's final text or reasoning part (the live notice counts
   as one while it is open). A turn whose output after the stall consists of tool
   calls only shows the transcript block but no `last turn stalled` line afterwards.

Unchanged from beta.4:

2. **Model-discovery probes carry the SDK's default client name.** Cosmetic in
   kiro-cli logs; no behavior impact.
3. **Live text credits still use the transient overlay.** Durable state is
   authoritative on every reconcile; nothing is double-counted.
4. **Local `file:` installs render a per-slot TUI error.** Registry installs are
   colon-free.
5. **No dollar cost anywhere.** Credits render in the TUI surfaces only. Expected, not
   a defect.
6. **Prerelease pins are rigid.** All v2-sensitive pins are exact and the
   compatibility target is the single tested commit above.

## [0.5.0-beta.4] - 2026-09-02

Supersedes 0.5.0-beta.3 at the same tested OpenCode commit. This release fixes a
host stall during "Kiro CLI Login", stops kiro-cli process accumulation when switching
reasoning effort, and adds the first plugin options. No re-login is needed.

### Compatibility

| Item | Value |
|---|---|
| Tested OpenCode commit (`upstream/v2` head, 2026-08-29) | `8ba434b5973856b2f32b8cd3543e154b25c413e6` |
| Package version | `0.5.0-beta.4` |

| Package | Pinned version | Where |
|---|---|---|
| `@opencode-ai/plugin` | `0.0.0-dev-18686` | devDependencies + peerDependencies (exact; the dev channel is the live v2 channel, pinned by exact version string, never by dist-tag; unchanged from beta.3) |
| `@opentui/solid` | `0.5.9` | dependencies (exact; sole published version satisfying the `>=0.5.9` peer floor; bundler-external, never bundled; unchanged) |
| `solid-js` | `1.9.12` | dependencies (exact; `@opentui/solid@0.5.9` peers this exactly; bundler-external, never bundled; unchanged) |
| `kiro-acp-ai-provider` | `3.1.0` | dependencies (exact; moved from `3.0.0`) |

Pin your install spec too: the host background-auto-refreshes unpinned npm plugin
packages, so a bare `"opencode-kiro"` `plugins` entry can silently move you off the
tested build. Use the exact `opencode-kiro@0.5.0-beta.4` spec.

### Added

- **Non-blocking login probe.** "Kiro CLI Login" now polls kiro-cli through the SDK's
  new `verifyAuthAsync` (the reason for the `3.1.0` pin). The previous probe ran
  kiro-cli synchronously on every 2-second poll tick, blocking the host's event loop
  for the duration of each kiro-cli call while a browser login was pending. Polling
  cadence (every 2 seconds, up to 120 seconds) is unchanged; the host stays
  responsive throughout.
- **Plugin options `agent`, `mcpTimeout`, `discover`.** Set them through the object
  form of the `plugins` entry in `opencode.json`:

  ```json
  {
    "plugins": [
      {
        "package": "opencode-kiro@0.5.0-beta.4",
        "options": { "agent": "opencode", "mcpTimeout": 45, "discover": true }
      }
    ]
  }
  ```

  `agent` (default `"opencode"`) is the kiro-cli agent name; `mcpTimeout` is the
  MCP tool-call timeout in minutes and must be a positive number of minutes; zero,
  negative, or non-numeric values fall back to the default (`45`); `discover: false`
  skips the setup-time model discovery kick-off (discovery on login/credential
  events still runs). Values of the wrong type fall back to the defaults and
  unknown keys are ignored. **Options are honored for npm-installed plugins only**: bundled/built-in
  plugin loads receive no options from the host, so the defaults always apply there.
  There is deliberately no `cwd` option; the working directory is derived per
  OpenCode location automatically.
- **Client identification.** The provider now identifies itself to kiro-cli as
  `opencode-kiro` (with the plugin version) during ACP initialization, so Kiro-side
  logs and diagnostics can tell plugin traffic apart from other ACP clients.

### Changed

- **One Kiro provider instance is shared across reasoning-effort variants.** The
  selected effort is applied per request through the plugin's `language` hook (the
  SDK's per-model override path) instead of baking it into the provider instance.
  Switching effort mid-session therefore no longer starts additional kiro-cli
  processes: verified live on the tested host, the number of kiro-cli processes did
  not grow across a high to low effort switch, where beta.3 created a separate
  provider instance (and kiro-cli process) for each effort variant used. The effort
  value that reaches kiro-cli is unchanged.
- **SDK pin `kiro-acp-ai-provider` `3.0.0` -> `3.1.0`.** Additive release: it adds
  `verifyAuthAsync`; the synchronous API the plugin used before is unchanged.
- **Starting a new "Kiro CLI Login" while one is pending now cancels the previous
  attempt.** Beta.3 left the earlier `kiro-cli login` child process running behind
  the new one. Now the previous attempt is stopped and its outcome is reported to the
  host as superseded (`Kiro CLI login superseded by a new login attempt.`); the new
  attempt proceeds normally. Only the newest attempt can store a credential.

### Fixed

- **Abandoned login attempts no longer surface an unhandled promise rejection.** A
  login that timed out, was cancelled, or was superseded before the host attached
  its result handler could previously emit an unhandled-rejection warning in the
  host process. The rejection is now always observed.
- **Provider reuse now works in production.** Kiro requests reuse one provider
  instance (one kiro-cli process) per configuration instead of constructing a fresh
  one every time. The cache key previously included a host-injected `fetch` function,
  which made it unusable; it now derives only from the plugin's own provider settings.

### Upgrading from beta.3

Change the `plugins` entry `opencode-kiro@0.5.0-beta.3` to `opencode-kiro@0.5.0-beta.4`
and restart opencode. No new config keys are required (the options above are
optional), no `cli.json` or `tui.json` entry, no re-login (credentials are host-owned
and carry over). The tested OpenCode commit did not move.

### Known limitations

New in this release:

1. **Model-discovery probes carry the SDK's default client name.** Only the main
   provider (the one that serves chat requests) identifies itself as `opencode-kiro`;
   the short-lived `listModels()` probe run during discovery bypasses the plugin's SDK
   hook and still announces the SDK's default client name to kiro-cli. Cosmetic in
   kiro-cli logs; no behavior impact.

Unchanged from beta.3:

2. **Live text credits still use the transient overlay.** At the tested commit the
   live `session.text.ended` reducer still drops the event's provider state, so
   in-turn credit updates come from the plugin's transient overlay. Durable state is
   authoritative on every reconcile; nothing is double-counted.
3. **Local `file:` installs render a per-slot TUI error.** The colon in a
   `name@file:<tarball>` install dirname defeats the host's OpenTUI loader shim; the
   failure is contained to the plugin's slots. Registry installs are colon-free.
4. **No dollar cost anywhere.** Kiro is subscription-metered; the catalog declares
   per-token `cost` 0, so every non-TUI cost surface shows $0.00 for Kiro sessions.
   Credits render in the TUI surfaces only. Expected, not a defect.
5. **Prerelease pins are rigid.** All v2-sensitive pins are exact and the
   compatibility target is the single tested commit above.

## [0.5.0-beta.3] - 2026-08-30

Supersedes 0.5.0-beta.2. If you run beta.2 on a current v2 host, upgrade: beta.2's
login/logout model reactivity is silently broken there (see Fixed).

### Compatibility

| Item | Value |
|---|---|
| Tested OpenCode commit (`upstream/v2` head, 2026-08-29) | `8ba434b5973856b2f32b8cd3543e154b25c413e6` |
| Package version | `0.5.0-beta.3` |

| Package | Pinned version | Where |
|---|---|---|
| `@opencode-ai/plugin` | `0.0.0-dev-18686` | devDependencies + peerDependencies (exact; the dev channel is the live v2 channel, pinned by exact version string, never by dist-tag) |
| `@opentui/solid` | `0.5.9` | dependencies (exact; sole published version satisfying the `>=0.5.9` peer floor; bundler-external, never bundled) |
| `solid-js` | `1.9.12` | dependencies (exact; `@opentui/solid@0.5.9` peers this exactly; bundler-external, never bundled) |
| `kiro-acp-ai-provider` | `3.0.0` | dependencies (exact, unchanged from v1) |

Pin your install spec too: the host background-auto-refreshes unpinned npm plugin
packages, so a bare `"opencode-kiro"` `plugins` entry can silently move you off the
tested build. Use the exact `opencode-kiro@0.5.0-beta.3` spec.

### Fixed

- **Credential-event migration across host generations (dual-listen).** Upstream
  removed the `integration.connection.updated` event as part of the new multi-account
  credentials feature, replacing it with `credential.updated` (empty payload) and
  `credential.switched` (`{integrationID, credentialID}`). beta.2 filtered its
  discovery listener on the removed name, so on any host carrying that removal
  (upstream `eb1ac54d73` / `62d9aa9838`) logging in mid-session never populated the
  Kiro model list and logging out never cleared it; a restart still picked the state
  up, which is what made the breakage silent. beta.3 accepts all three event names
  and keeps re-checking `connection.active("kiro")` as the single source of truth, so
  behavior is identical whichever scheme the host speaks. Validated end to end on the
  tested host: start logged out (0 Kiro models), mid-session Kiro CLI Login (18
  models on the same server process, no restart), logout (models cleared, no restart);
  on that host the old event name fired zero times.
- **Multi-account credentials.** Current hosts can store multiple Kiro credentials
  (auto-labeled "Kiro", "Kiro 2", ...). Switching between them fires a genuine
  `credential.switched`; discovery re-checks the active connection and the model list
  stays correct. Because `credential.updated` carries no `integrationID`, any
  credential change on the host re-runs Kiro discovery while Kiro is connected; this
  is benign (the re-check is coalesced and fail-open).

### Changed

- **Re-pin to the current v2 head.** Tested OpenCode commit moved
  `1cf61593b5ec204619b3f679fe418fec10ca5934` -> `8ba434b5973856b2f32b8cd3543e154b25c413e6`
  (about one week of upstream v2 development, including the credential-event rename);
  `@opencode-ai/plugin` moved `0.0.0-dev-17968` -> `0.0.0-dev-18686` (the CI build of
  the pinned head) and `@opentui/solid` moved `0.5.7` -> `0.5.9` per the new `>=0.5.9`
  peer floor (`solid-js` stays exactly `1.9.12`).
- **Additive host surface absorbed.** The plugin API at this pin adds optional
  surfaces (`vcs`, location/permission/generate context, `Credential.OAuth.expires`
  widened to an integer schema); all additive, no plugin behavior change. Slot claims,
  `tui: true` auto-load, forms auth, effort variants, and the credits surfaces carry
  over from beta.2 unchanged and were re-validated end to end at the new commit.

### Upgrading from beta.2

Either check tells you whether your host is affected:

- **Event names.** Connect or disconnect any integration and watch the host event
  stream: if it publishes `credential.updated` / `credential.switched` instead of
  `integration.connection.updated`, beta.2's discovery listener is dead on that host.
- **Upstream commits.** If your OpenCode checkout contains `eb1ac54d73` / `62d9aa9838`,
  your host is affected. Those landed after beta.2's tested `1cf61593b5` (2026-08-23)
  and at or before beta.3's `8ba434b597` (2026-08-29). A host at beta.2's own tested
  commit predates the removal and is not affected.

To upgrade, change the `plugins` entry `opencode-kiro@0.5.0-beta.2` to
`opencode-kiro@0.5.0-beta.3` and restart opencode. No new config keys, no `cli.json`
or `tui.json` entry, no re-login (credentials are host-owned and carry over).

### Known limitations

Unchanged from beta.2:

1. **Live text credits still use the transient overlay.** At the tested commit the
   live `session.text.ended` reducer still drops the event's provider state, so in-turn
   credit updates come from the plugin's transient overlay. Durable state (fixed
   upstream) is authoritative on every reconcile; nothing is double-counted.
2. **Local `file:` installs render a per-slot TUI error.** The colon in a
   `name@file:<tarball>` install dirname defeats the host's OpenTUI loader shim; the
   failure is contained to the plugin's slots. Registry installs are colon-free and
   fully verified; this affects local tarball validation only.
3. **No dollar cost anywhere.** Kiro is subscription-metered; the catalog declares
   per-token `cost` 0, so every non-TUI cost surface shows $0.00 for Kiro sessions.
   Credits render in the TUI surfaces only. Expected, not a defect.
4. **Prerelease pins are rigid.** All v2-sensitive pins are exact and the
   compatibility target is the single tested commit above.

## [0.5.0-beta.2] - 2026-08-23

Supersedes 0.5.0-beta.1, which targeted an older v2 snapshot and an older plugin API
channel.

### Compatibility

| Item | Value |
|---|---|
| Tested OpenCode commit (`upstream/v2` head, 2026-08-23) | `1cf61593b5ec204619b3f679fe418fec10ca5934` |
| Package version | `0.5.0-beta.2` |

| Package | Pinned version | Where |
|---|---|---|
| `@opencode-ai/plugin` | `0.0.0-dev-17968` | devDependencies + peerDependencies (exact; the dev channel is the live v2 channel, pinned by exact version string, never by dist-tag) |
| `@opentui/solid` | `0.5.7` | dependencies (exact; sole published version satisfying the `>=0.5.7` peer floor; bundler-external, never bundled) |
| `solid-js` | `1.9.12` | dependencies (exact; `@opentui/solid@0.5.7` peers this exactly; bundler-external, never bundled) |
| `kiro-acp-ai-provider` | `3.0.0` | dependencies (exact, unchanged from v1) |

The `next` dist-channel that beta.1 pinned from (`0.0.0-next-16420`) is stale.

### Added

- **Single-config install via `tui: true`.** The server plugin declares the new
  `tui: true` flag, so the host TUI auto-loads the package's `./tui` entrypoint from
  the one server `plugins` entry. The beta.1 two-file setup (server `plugins` entry
  plus a TUI entry in the global `cli.json`) is obsolete: remove any old
  `"opencode-kiro"` `cli.json` entry. A single `"-kiro"` directive now disables both
  halves.
- **Credits chip revived, in the prompt footer row.** The compact credits chip
  (descoped in beta.1 when `session.composer.top` was removed upstream) renders again:
  one line with the session's credits total in the prompt footer row beside the host
  cost/context display, alongside the sidebar box. It claims `prompt.footer.status`
  additively; the footer's `sessionID` is optional, so the chip is withheld on
  session-less footers, and it renders in both normal and shell prompt modes.
- **Theme-aware styling.** `context.theme` is now a typed `ResolvedTheme`; the box and
  chip pick up the host theme's text tokens (header = default text token, totals =
  subdued token), feature-detected. With no or a misshapen theme the views keep
  default terminal styling. This reverses beta.1's "default styling" limitation.

### Changed

- **Re-pin to the current v2 head.** Tested OpenCode commit moved
  `b47cfbee7c4fd24e5d73e5753b4755db62a92a63` -> `1cf61593b5ec204619b3f679fe418fec10ca5934`
  (about four weeks of upstream v2 development); the plugin API pin moved from the
  stale `next` channel to `@opencode-ai/plugin@0.0.0-dev-17968`, and `@opentui/solid`
  moved `0.4.5` -> `0.5.7` per the new peer floor.
- **TUI slot claims.** The host replaced the `SlotName`-keyed `ui.slot(name, render)`
  API with claims (`ui.slot({ append: "<path>", render })`). Both surfaces are
  additive `append` claims: they compose with built-in content and never replace it.
- **Credits workaround narrowed to a live-only overlay.** The durable path is fixed
  upstream: the server now persists provider state (`part.state.credits` /
  `part.state.creditsUnit`) on text end, so `message.list` carries credits after
  sync/reload and fresh TUI mounts paint correct totals with no plugin store. The live
  event path still drops provider state at this commit, so the transient store
  remains purely as a live overlay during streaming turns; the durable-wins reconcile
  keeps totals exact and never double-counts.
- **Transient overlay hosted in TUI `storage.memory`.** The live-overlay state lives
  in the host's TUI memory storage (feature-detected, falls back to a local map), so
  it survives plugin hot reloads under the new npm-channel plugin management.
- **Provider activation.** The catalog transform was audited against the new required
  `Provider.Info.activation` field; providerID-scoped `aisdk` hooks are used where the
  promise API exposes them.

### Removed

- **Sidebar consent prompt.** Upstream deleted the integration prompts API in favor
  of forms (`Form.Fields` / `Form.Answer`), which forced the removal of the beta.1
  "Enable the Kiro credits sidebar?" select during `opencode auth login`. `tui: true`
  auto-load makes consent-driven TUI config pointless anyway. The "Kiro CLI Login"
  method now carries no form and no prompts; login behavior is otherwise unchanged.

### Known limitations

1. **Live text credits use the transient overlay.** At the tested commit the live
   `session.text.ended` reducer copies only the ended text and drops the event's
   provider state, so in-turn credit updates come from the plugin's transient overlay
   keyed by `(sessionID, assistantMessageID, ordinal)`. Durable state is authoritative
   on every reconcile; nothing is double-counted.
2. **Local `file:` installs render a per-slot TUI error.** The colon in a
   `name@file:<tarball>` install dirname defeats the host's OpenTUI loader shim. New
   at this snapshot: the failure is contained (a dismissible per-slot error notice
   instead of the beta.1 whole-TUI crash); transcript, composer, and built-ins keep
   working. Registry installs are colon-free and fully verified.
3. **No dollar cost anywhere.** Kiro is subscription-metered; the catalog declares
   per-token `cost` 0, so every non-TUI cost surface (ACP clients, web, desktop,
   share pages, CLI cost output) shows $0.00 for Kiro sessions. Expected, not a defect.
4. **Prerelease pins are rigid.** All v2-sensitive pins are exact and the
   compatibility target is the single tested commit above.

## [0.5.0-beta.1] - 2026-07-29

First prerelease on the OpenCode v2 plugin contract.

### Compatibility

| Item | Value |
|---|---|
| Tested OpenCode commit (`upstream/v2` head) | `b47cfbee7c4fd24e5d73e5753b4755db62a92a63` |
| Package version | `0.5.0-beta.1` |

| Package | Pinned version | Where |
|---|---|---|
| `@opencode-ai/plugin` | `0.0.0-next-16420` | devDependencies + peerDependencies (exact) |
| `@opentui/solid` | `0.4.5` | dependencies (exact; peer floor and max published; bundler-external, never bundled) |
| `solid-js` | `1.9.12` | dependencies (exact; `@opentui/solid@0.4.5` peers this exactly; bundler-external, never bundled) |
| `kiro-acp-ai-provider` | `3.0.0` | dependencies (exact, unchanged from v1) |

`@opencode-ai/plugin@0.0.0-next-16420` was the only published layout matching the v2
contract at the tested commit; the `latest` / `beta` / `dev` dist-tags carried the
stale v1-era layout at the time.

### Changed (from 0.4.0)

- **Plugin contract.** Both entries moved from v1 wrapper properties to v2
  `{ id, setup(context) }` with aggregated, idempotent cleanup.
- **Auth.** Registers Integration `kiro` with the "Kiro CLI Login" OAuth method.
  Success stores a minimal `Credential.OAuth` presence record (`expires: 0`, no
  refresh callback); kiro-cli owns credential storage and refresh.
- **Models.** Discovery runs `listModels()` outside catalog transforms and applies
  the validated capture via transform + reload; exact ID intersection, effort-variant
  merge, and fail-open discipline are preserved from v1. A minimal self-registration
  fallback covers catalogs without a `kiro` entry.
- **Provider ownership.** The AISDK `sdk` hook always sets a plugin-owned
  `kiro-acp-ai-provider` instance (guarding against the host's dynamic provider
  creating an unowned one), with `cwd`, `agent`, `trustAllTools`, `mcpTimeout`, and
  `contextWindows` options.
- **Credits.** Read key-unwrapped from `part.state.credits` / `part.state.creditsUnit`
  (v1 read `part.metadata.kiro`). The TUI credits surface is sidebar-only: a live
  credits box in the v2 `sidebar.content` slot. The tested commit's typed slot set
  removed `session.composer.top`, so the composer chip was descoped and its
  information folded into the sidebar box.
- **Configuration.** Server plugin config uses the plural `plugins` array in OpenCode
  config; TUI plugin config uses the `plugins` array in the global `cli.json`.
  `tui.json` is legacy migration input only; the plugin never touches it in v2.

### Removed

- v1 behaviors: synthetic token expiry, `auth.json` sniffing, startup toast checks,
  and all consent-driven host-config file mutation.

### Known limitations

1. **No slot ordering.** V2 slots have no order parameter; the sidebar credits box
   renders where the host places `sidebar.content` contributions.
2. **Default styling instead of theme tokens.** The pinned snapshot exposes no
   supported theme-token API to plugin views.
3. **Reduced toast feedback.** Auth feedback is connect-flow text; the plugin's core
   deliberately does not depend on the churning TUI toast API.
4. **Live text-credits workaround.** At the tested commit the host TUI's
   `session.text.ended` reducer drops the event's provider state, so credits attached
   to a just-ended text part never reach durable TUI state during a live turn. The
   plugin works around this with a transient per-session store keyed by
   `(sessionID, assistantMessageID, ordinal)`; every durable read reconciles the store
   first so durable state stays authoritative and nothing is double-counted.
5. **Prerelease pins are rigid.** `@opentui/solid@0.4.5` is both the peer floor and
   the maximum published version, and it peers `solid-js@1.9.12` exactly.

## [0.4.0] - 2026-07-18

Stable OpenCode v1 line (`main` branch, npm `latest`; `opencode >= 1.16.0`). Uses the
v1 plugin contract throughout: singular `plugin` arrays in `opencode.json` and
`tui.json`, the `opencode plugin opencode-kiro` installer, and `part.metadata.kiro`
credits. Full documentation: the README at the `v0.4.0` tag.

[0.6.4]: https://www.npmjs.com/package/opencode-kiro/v/0.6.4
[0.6.3]: https://www.npmjs.com/package/opencode-kiro/v/0.6.3
[0.6.2]: https://www.npmjs.com/package/opencode-kiro/v/0.6.2
[0.6.1]: https://www.npmjs.com/package/opencode-kiro/v/0.6.1
[0.6.0]: https://www.npmjs.com/package/opencode-kiro/v/0.6.0
[0.5.2]: https://www.npmjs.com/package/opencode-kiro/v/0.5.2
[0.5.1]: https://www.npmjs.com/package/opencode-kiro/v/0.5.1
[0.5.0]: https://www.npmjs.com/package/opencode-kiro/v/0.5.0
[0.5.0-beta.7]: https://www.npmjs.com/package/opencode-kiro/v/0.5.0-beta.7
[0.5.0-beta.5]: https://www.npmjs.com/package/opencode-kiro/v/0.5.0-beta.5
[0.5.0-beta.4]: https://www.npmjs.com/package/opencode-kiro/v/0.5.0-beta.4
[0.5.0-beta.3]: https://www.npmjs.com/package/opencode-kiro/v/0.5.0-beta.3
[0.5.0-beta.2]: https://www.npmjs.com/package/opencode-kiro/v/0.5.0-beta.2
[0.5.0-beta.1]: https://www.npmjs.com/package/opencode-kiro/v/0.5.0-beta.1
[0.4.0]: https://github.com/NachoFLizaur/opencode-kiro/tree/v0.4.0
