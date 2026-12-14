# opencode-kiro

> **0.5.x is the stable OpenCode 2 line**, tested on **2.0.29**.
> **OpenCode v1 users should pin `opencode-kiro@0.4.0`.**
> See [docs/COMPATIBILITY.md](./docs/COMPATIBILITY.md) for exact pins and the tested OpenCode SHA.

The ACP-compliant [Kiro](https://kiro.dev) plugin for [opencode](https://opencode.ai).

The plugin supplies:

- **Auth** via the official `kiro-cli` login flow: it registers the `kiro` integration
  with a **Kiro CLI Login** OAuth method (`opencode auth login`)
- **Models at startup**: 25 bundled Kiro models supply routes before discovery.
  After auth, Kiro's live account inventory replaces that list and supplies its
  runtime reasoning-effort variants
- **Provider ownership**: an AISDK hook constructs the provider from
  [`kiro-acp-ai-provider`](https://www.npmjs.com/package/kiro-acp-ai-provider) with the
  right options (`cwd`, `agent`, `mcpTimeout`, `stall`) and per-model
  context-window overrides
- **TUI credits display**: a live Kiro credits box in the sidebar and a compact
  credits chip in the prompt footer row beside the host cost/context display, both
  styled with the host's active theme tokens - discovered from the package's `./tui`
  export using the same single config entry

`kiro-acp-ai-provider` talks to your locally installed `kiro-cli` over Kiro's
[Agent Client Protocol](https://agentclientprotocol.com) (ACP). This is the supported
integration path: requests go through kiro-cli exactly like Kiro's own IDE clients,
with no credential scraping and no reuse of Kiro credentials against other providers.

## Compatibility

This release is tested against **OpenCode 2 stable 2.0.29**:

| Item | Value | Notes |
|---|---|---|
| Tested OpenCode commit (`v2.0.29` tag) | `042d0832f5f3a73eaa039a58a7d565776f6d4290` | |
| `@opencode/plugin` | `2.0.20` | devDependencies (exact; types and tests only); no peer dependency |
| Package version | `0.5.2` | |

Full pin table and verification steps: [docs/COMPATIBILITY.md](./docs/COMPATIBILITY.md).
**Targets OpenCode 2 stable 2.0.x**, with `@opencode/cli@2.0.29` as the reference host.
0.5.2 is tested on 2.0.29; later releases are not guaranteed to work. No peer
dependency is declared because the host supplies the plugin API at runtime.
Older hosts, including build `0.0.0-beta-19271` from the
former CLI package scope, are **not supported by 0.5.2**; use
`opencode-kiro@0.5.0-beta.5` on those hosts. There is no `engines.opencode` constraint.

## Prerequisites

| Requirement | Notes |
|---|---|
| [kiro-cli](https://kiro.dev/docs/cli/) | Must be installed and on `PATH`; a Kiro subscription / AWS Builder ID account |
| [Node.js](https://nodejs.org) `>= 20` | Enforced via `engines.node`. |
| OpenCode 2 stable 2.0.x, tested on 2.0.29 | Later releases are not guaranteed to work. See [Compatibility](#compatibility) for the reference host and development pin. This release does not support OpenCode v1. |

OpenTUI 0.5.12 (`@opentui/core`, pulled in by `@opentui/solid`)
declares `node >=26.4.0`, so an install with `engine-strict` enabled refuses older
Node versions even though the plugin itself declares `>=20`.

## Install and configure

**One config entry — that's the whole setup.** Add the package to the **`plugins`**
array (plural) of your OpenCode config. That is any `opencode.json` or `opencode.jsonc`
(or `.opencode/opencode.json`) found walking up from the project directory, or the
global `~/.config/opencode/opencode.json`:

```json
{
  "plugins": ["opencode-kiro@0.5.2"]
}
```

> ⚠️ **Always pin the exact version, as above.** This keeps installs reproducible.
> The host checks unpinned specs (bare, tag or range) for newer versions in the
> background and marks them outdated; it installs an update only when you trigger
> one (`opencode2 plugin update`, or the update action in the TUI Plugins dialog)
> or after the cache is cleared. An exact version is never re-resolved.
> Use the exact `opencode-kiro@0.5.2` spec.

The object form pins the same version and takes the plugin options described in
[Plugin options](#plugin-options):

```json
{
  "plugins": [
    {
      "package": "opencode-kiro@0.5.2",
      "options": {}
    }
  ]
}
```

This loads the server entry (`./server` export): auth, model discovery, and provider
ownership. The host **discovers the TUI half from the package's `./tui` export** -
the sidebar credits box and the prompt footer credits chip appear with no further
configuration. **No `cli.json` TUI entry is needed.**

### Plugin options

All options are optional and apply to configured plugins from npm or a local
directory; omit the `options` object entirely to get the defaults.

| Option | Type | Default | Meaning |
|---|---|---|---|
| `agent` | string | `"opencode"` | kiro-cli agent name the provider runs under |
| `mcpTimeout` | number | `45` | Longest time one tool call may run, in **minutes**. When it expires, the whole OpenCode run stops; see [Interrupting a turn](#interrupting-a-turn). |
| `discover` | boolean | `true` | Set `false` to skip the setup-time model discovery kick-off when Kiro is already connected. Discovery triggered by login/credential events still runs. |
| `engine` | `"v2"` or `"v3"` | SDK default | Only in releases after 0.5.2. Omit to use the SDK default (v3 with automatic v2 fallback in SDK 4.0.0). Explicit choices are forwarded even without discovery; invalid values produce one diagnostic and are ignored as unset. See [Engines](#engines). |
| `stall` | object | `{ "afterMs": 10000, "live": "reasoning" }` | Stall notice for turns with no model output. `afterMs` is the silence threshold in milliseconds (`0` disables stall detection entirely); `live` is `"reasoning"` (live notice in the transcript, visible only when thinking is shown) or `"off"` (no stall UX in the TUI; metadata still emitted for other consumers). See [Slow responses](#slow-responses). |

```json
{
  "plugins": [
    {
      "package": "opencode-kiro@0.5.2",
      "options": {
        "agent": "opencode",
        "mcpTimeout": 45,
        "discover": true,
        "stall": { "afterMs": 10000, "live": "reasoning" }
      }
    }
  ]
}
```

A value of the wrong type falls back to its default; unknown keys are ignored. The
contract per option: `mcpTimeout` must be a positive number of minutes; zero, negative,
or non-numeric values fall back to the default (`45`); an empty `agent` string falls
back to `"opencode"`. `stall` must be an object; both members are optional and each is
checked on its own - `afterMs` must be a number of milliseconds of `0` or more, `live`
must be exactly `"off"` or `"reasoning"`. An invalid member is dropped while the valid
one is kept, and an object with nothing valid left counts as omitted (defaults apply).

> **Options are honored for configured plugins: npm specs and local directory specs.**
> The host passes `options` for both `"package": "opencode-kiro@<version>"` and
> `"package": "/absolute/path/to/opencode-kiro/dist"`. Configured `name@file:` tarball
> installs also receive options. Bundled or built-in plugin loads receive `{}`, so
> **the defaults always apply there** regardless of what you write in `options`.

`engine` and `agent` are read only from these plugin options. Values for them in the
Kiro provider or model settings are ignored, with one log line.

There is **no `cwd` option**. The working directory handed to kiro-cli is derived
automatically from the OpenCode location the plugin is set up for, once per location;
a user-supplied path could only be less accurate.

### Engines

The `engine` option exists only in releases after 0.5.2.

**Required SDK:** `kiro-acp-ai-provider` is pinned to exactly `4.0.0`.
SDK 4.0.0 provides engine selection, automatic fallback, engine display and
Kiro-originated tool cancellation, with the v3 default,
`getClient().getEngineStatus()` and `onToolCallCancelled()`.

v2 is Kiro's previous engine, which no longer receives new features. The SDK keeps
it as a fallback for kiro-cli installations that cannot run v3.

- **Unset means the SDK default: v3.** The plugin does not force an engine when
  `engine` is omitted. Startup checks compatibility without sending a prompt.
- **Automatic fallback:** when the installed kiro-cli cannot run v3 safely, the
  SDK selects v2 and warns once per process with the cause. It never switches
  engines mid-conversation. Model discovery uses the resolved engine, not an
  assumption about the default.
- **`"engine": "v2"`** forces v2. **`"engine": "v3"`** forces v3 and refuses
  startup with the named cause if v3 cannot run; an explicit v3 never silently
  falls back. Compatibility refusals and agent-mode policy errors are not retried.
- **Engine display:** after successful startup the server logs
  `[opencode-kiro] active engine: v3 (default)`, or the actual engine and fallback
  reason. The TUI shows an informational toast such as `Engine v3 (default)`;
  fallback is a warning such as `Engine v2 (default); fallback: <cause>`. A normal
  toast lasts 5 seconds, a fallback warning 10 seconds, and unchanged status is
  not repeated. This is not a permanent status line or a transcript message;
  the full reason remains in the server log. With discovery disabled, status is
  reported after the first request that starts the provider's main client.

Engine notices use read-only RPC and never reload integration or provider
definitions. Bundled model routes and provider settings are published before
discovery, without relying on models.dev. Requests wait for the engine check and
account inventory before being sent; see [Models](#models).

The plugin does not pass `trustAllTools` on either engine. With SDK 4.0.0,
the configured agent uses the SDK's own-bridge one-time approval policy, including
when the default falls back to v2. The flag is unnecessary with an agent on v2 and
has no effect on v3, so omitting it avoids the v3 ignored-option warning.

To force v2, replace `<version>` with a release newer than 0.5.2:

```json
{
  "plugins": [
    { "package": "opencode-kiro@<version>", "options": { "engine": "v2" } }
  ]
}
```

### Slow responses

When the Kiro backend is overloaded, kiro-cli retries the request on its own and the
turn produces no output for a while - a spinner with nothing behind it. The `stall`
option controls how the plugin surfaces that wait:

- **By default** (`afterMs: 10000`, `live: "reasoning"`): after 10 seconds without
  model output, a short reasoning block appears in the transcript:
  *"Kiro: no output for 10s - still waiting for output."*
  It adds a line only when kiro-cli logs an error during the silence, for example
  *"Kiro: no output for 20s - kiro-cli logged ModelOverloaded; the model may be
  overloaded and kiro-cli is retrying."* Other errors are named without that guess.
  The block closes with *"output resumed after Ns"* or *"turn ended after Ns without
  further output"*, followed by the logged reason in parentheses when there is one,
  such as `output resumed after Ns (ModelOverloaded)`. The block is separate from the
  model's own reasoning and text; the answer is unaffected. The TUI shows it
  **collapsed by default (click to expand)**, and only when it shows thinking
  (`session.thinking: "show"` in `cli.json`).
- **`live: "off"`** means no stall UX in the TUI: no transcript notice and no
  footer/box stall line. Stall metadata is still emitted for other consumers.
- **`afterMs: 0`** disables stall detection entirely: no transcript notice and no stall
  metadata. Any other value changes the silence threshold (in milliseconds).

```json
{
  "plugins": [
    {
      "package": "opencode-kiro@0.5.2",
      "options": { "stall": { "live": "off" } }
    }
  ]
}
```

The notice is informational only; it never cancels or retries the turn. The credits
surfaces do not show it. The texts above are those of `kiro-acp-ai-provider` 4.0.0.

The reason comes from kiro-cli's own log:

- v3: `kiro.log` in the log directory kiro-cli reports, normally
  `~/.kiro/logs/<start time>-<process id>/`.
- v2: `kiro-log/kiro-chat.log` in your temp directory, or in `$XDG_RUNTIME_DIR` on
  Linux when that is set.

### Interrupting a turn

This needs OpenCode 2.0.21 or later. With an older version the plugin still works, but
an interrupted turn may keep running in Kiro.

When you interrupt a session, the plugin stops the open Kiro turn of that session,
including a subagent session. Other sessions keep running.

In the other direction, `onToolCallCancelled(callId)` from the SDK
interrupts the OpenCode session running that exact tool call. OpenCode exposes a
session interrupt, not a per-call stop, so other work in the same run can also be
stopped. A cancellation received before tool dispatch refuses that call while its
ID is retained (the newest 1024 early cancellations). Missing host hooks or the
interrupt API are logged; the SDK still releases its bridge, but the plugin cannot
guarantee that host work stops. Interruption is cooperative: a tool that ignores
its abort signal may leave external work running.

### Disabling

One `"-kiro"` directive in the same `plugins` array disables **everything**: it removes
the server plugin and its discovered `./tui` entrypoint, so the TUI half never
activates either:

```json
{
  "plugins": ["opencode-kiro@0.5.2", "-kiro"]
}
```

### Legacy `tui.json` (v1)

`tui.json` is **legacy v1 configuration** and, under v2, is **migration input only**:
the host may read it when migrating old setups, and this plugin **never modifies it**.
Do not add new entries to `tui.json` (or to `cli.json` — neither is used by this
plugin anymore); the single `plugins` entry above is the only configuration.

### Local development (path source)

Build a local checkout, then point the `plugins` entry at the **absolute path of its
built `dist/` directory**. No pack or registry publish is needed:

```bash
git clone https://github.com/NachoFLizaur/opencode-kiro && cd opencode-kiro
npm install && npm run build
```

```json
{ "plugins": ["/absolute/path/to/opencode-kiro/dist"] }
```

For this directory source the host resolves `dist/server.js` and `dist/tui.js`
directly. Use the directory, not the package root or a direct `.js` file. Rebuild
with `npm run build` after edits. Options also work with the object form's `package`
set to this directory path.

**Tarball caveat (`name@file:` only):** if you instead run `npm pack` and configure
`opencode-kiro@file:/absolute/path/to/opencode-kiro-0.5.2.tgz`, the colon in the
installed directory name defeats the host's OpenTUI loader shim. The plugin's slots
show a contained error notice instead of the credits views; the rest of the TUI
keeps working. Use the colon-free absolute `dist/` directory example above or a
registry install (`opencode-kiro@0.5.2`) to avoid this tarball-specific issue.

For package installs, the host resolves the `./server` and `./tui` exports. Each
entry module exports its own `id`: the server plugin's id is `kiro` and the TUI
plugin's id is `opencode-kiro`. There is no separate TUI directive to manage -
`-kiro` (the server id) is the single kill-switch, and host logs use `kiro` for the
server half and `opencode-kiro` for the TUI half.

## Auth

```bash
opencode auth login
```

Select the **Kiro** integration, then the **Kiro CLI Login** method:

- **Already logged in to kiro-cli**: immediate success; the existing kiro-cli session is reused.
- **Not logged in**: the plugin launches `kiro-cli login`, which opens a browser window.
  Complete the login there; the plugin polls for up to 120 seconds and stores a minimal
  credential record when kiro-cli reports success.

There is no configuration prompt during login; the sidebar and footer credits surfaces
auto-load from the single `plugins` entry.

If the flow times out, authenticate directly with kiro-cli (`kiro-cli login`) and run
`opencode auth login` again; the fast path then completes immediately.

kiro-cli owns credential storage and refresh — OpenCode never stores real AWS tokens,
and the plugin implements no refresh callback.

### Logged out of Kiro CLI

If you run `kiro-cli logout` while OpenCode is open, the plugin checks kiro-cli's login
state on the next Kiro turn, not when you select a model. These are fresh checks, at
most once per 60 seconds per project location while authenticated. If you send within
60 seconds of an authenticated check, no new check runs; the logout is noticed on the
next Kiro turn after that window expires.

The first definitive logged-out result shows a confirm dialog titled **"Kiro CLI is
logged out"** with the message **"Reconnect now?"**:

- **Confirm** removes the stored Kiro connection and opens the connect dialog.
- **Cancel or dismiss** does nothing immediately and defers reconnecting. A follow-up
  check runs about 6 seconds after the first logged-out result. If it also reports
  logged out, the stale connection is removed automatically, even if you cancelled.
  Kiro models then disappear until you reconnect through `/connect`. The dialog is
  not shown again for the same logout.
- **An inconclusive check** (kiro-cli unreachable or timed out) never removes the
  connection. An inconclusive follow-up is tried once more about 6 seconds later; if
  that is also inconclusive, the connection stays in place unless you confirm the
  dialog or a later Kiro turn's check confirms the logout. Logging back in before
  confirmation stops the automatic removal once an authenticated check succeeds.

To reconnect later, run `kiro-cli login`, then use `/connect`, select **Kiro**, and
choose **Add account** / **Kiro CLI Login**. A turn that fails with kiro-cli's
not-logged-in error is not retried; reconnect before sending again.

## Models

The plugin bundles 25 Kiro models with context/output limits, modalities and
effort variants, so an already-connected installation has routes immediately,
even without a models.dev catalogue. The TOMLs are compiled into the server;
there is no runtime model-file lookup.

After authentication, discovery is authoritative for the account: absent bundled
models are removed, new IDs are added with host-default metadata, and known IDs
keep their bundled limits. Nonempty runtime effort lists replace the bundled
variants in runtime order; an optional baseline sets the model's base effort.
A successful empty inventory removes all models. Failed or duplicate inventories
retain the last valid snapshot. Publication requests `provider.reload`; no
model-domain transform is registered. Unrelated provider settings are retained;
inventory and context-window maps never enter the provider cache key.

Once an account inventory is published, temporary rediscovery failures do not
pause requests or replace readiness with an old error. During initial retries,
each request keeps its own 60-second wait, including retry pauses. At that bound,
a request proceeds without a discovered list if this account's discovery has
already returned a non-final failure; the SDK validates the model. A probe's
own timeout is not a returned answer. If retries run out without a list, or the
first inventory has duplicate IDs, requests proceed without a discovered list
and the SDK validates the model. Login and
engine refusals remain terminal. Credential updates for other integrations are
ignored; a same-account refresh does not discard queued messages.

With discovery enabled, the first request waits for the engine check and model
inventory instead of failing because the route has not appeared yet. Waiting
requests are admitted once, in order, through the same provider instance used
by later turns. A model unavailable for the account fails by name; startup
failures preserve their cause. Waiting is bounded to 60 seconds; if startup has
returned no answer, the message fails without being sent. A known non-final
discovery failure instead permits the SDK-validation fallback above. Stopping
while queued cancels only that request; later discovery cannot send it.
`discover:false` skips the setup-time
inventory wait; credential-triggered discovery still runs as before.

After about one second of waiting, the TUI shows `Kiro is starting…` for three
seconds and the server logs one line. When waiting ends, the TUI shows the known
engine line again if available. OpenCode's public toast API offers show only,
not clear/update: a hovered or queued toast can delay visual replacement.
Headless mode gets the server log line, but attached `opencode run` does not
automatically render it; use server logs or `OPENCODE_PRINT_LOGS=1` where supported.

The host's own variant generation uses a package-keyed protocol map in
`packages/core/src/variant.ts`. It has no Kiro or generic `aisdk:` entry, so it
generates no variants for `aisdk:kiro-acp-ai-provider`. Runtime effort enrichment
remains the plugin's responsibility.

Discovery is bounded and self-healing: a probe that gets no answer from kiro-cli within
60 seconds is treated as failed, and a failed probe is retried while Kiro stays
connected (after 5, 20, and 60 seconds) before giving up until the next login or
credential change. Each failure is reported on the server's stderr with an
`[opencode-kiro]` prefix - visible in `opencode serve` output, or from the TUI with
`OPENCODE_PRINT_LOGS=1` - so a missing model list is never silent. A login triggers one
probe per project location, however many credential events the host emits for it.

List the resulting models with:

```bash
opencode models
opencode run -m kiro/<exact-model-id> "hello"
```

Effort-capable models expose their variants through OpenCode's model-variant selection:
pick the variant to choose a reasoning-effort level. The selected level is applied per
request, and one provider instance (one kiro-cli process) serves every effort level, so
switching effort does not start additional kiro-cli processes. Kiro cannot disable
thinking, so even the lowest level still produces a reasoning trail.

## Credits in the TUI

Kiro is subscription-metered: requests consume **credits**, and the dollar cost
OpenCode normally displays for Kiro turns is always $0.00. To surface credits the TUI
plugin renders two surfaces:

- a Kiro credits box in the sidebar (`sidebar.content` claim), showing the session's
  live credits total and unit
- a compact credits chip in the prompt footer row beside the host cost/context
  display (`prompt.footer.status` claim) with the same total

Both are additive `append` claims — they compose with the host's built-in content and
never replace it — and both pick up the active theme's text tokens (feature-detected;
with no theme they fall back to default terminal styling). They render only for
sessions that carry Kiro credit data; other sessions are unchanged. The credits value
and unit come from the provider state the host persists on each message part
(`part.state.credits` / `part.state.creditsUnit`); nothing is hardcoded client-side.
The only configuration needed is the single `plugins` entry from
[Install](#install-and-configure) - the host discovers the TUI half from `./tui`.

Durable credits are read straight from host message state (the host persists provider
state on text end). While a turn is still streaming,
credits for just-ended text are picked up live through a transient overlay that works
around a host reducer bug at the pinned snapshot (the live event path still drops
provider state); once durable state arrives it is authoritative and nothing is
double-counted. See [CHANGELOG.md](./CHANGELOG.md) for details.

## Known limitations

- Conversations that run without tools (for example an agent with all tools disabled)
  can lose earlier context after the first turn, because OpenCode's title request
  and the main turn can end up sharing one Kiro session. This is a known,
  pre-existing issue with a fix planned for a later release.
- Compaction completes, but the Kiro session may not receive the earlier conversation
  or the compaction summary, so the following turns can miss context. This is a
  known, pre-existing issue with a fix planned for a later release.
- **Live text credits use a transient overlay.** The durable credits path is fixed
  upstream, but the live `session.text.ended` reducer still drops provider state at
  the tested SHA, so in-turn updates come from the plugin's transient overlay
  (durable state always wins on reconcile). See
  [Credits in the TUI](#credits-in-the-tui) and [CHANGELOG.md](./CHANGELOG.md).
- **Credits render in the TUI only.** Every other cost surface (ACP clients, web,
  desktop, share pages, CLI cost output) shows $0.00 for Kiro sessions because the
  catalog declares Kiro's per-token `cost` as 0 (subscription-metered, no per-token
  pricing). That is expected, not a defect.
- **`name@file:` tarball installs show a per-slot TUI error.** The colon in a `name@file:`
  install dirname defeats the host's OpenTUI loader shim; the failure is contained to
  the plugin's slots (dismissible error notice, host TUI unaffected). Registry
  installs and the absolute `dist/` directory source avoid that colon-path issue.
- **Reduced toast feedback.** Auth-flow feedback is delivered as connect-flow text
  rather than toasts; this plugin's core deliberately does not depend on the churning
  TUI toast API.
- **Tested reference host.** 0.5.2 targets OpenCode 2 stable 2.0.x and is tested
  on 2.0.29; later releases are not guaranteed to work. No peer dependency is
  declared; the host supplies the plugin API at runtime. The exact development
  pin is for types and tests only. See [Compatibility](#compatibility).

## How it works

- **Auth (Integration + Credential)**: the plugin upserts the `kiro` integration with a
  "Kiro CLI Login" OAuth method. `verifyAuthAsync` from `kiro-acp-ai-provider` is the
  auth authority (it delegates to kiro-cli without blocking the host's event loop);
  success is stored as a minimal `Credential.OAuth` presence record. Starting a new
  login while one is pending cancels the earlier attempt.
- **Model discovery (provider transform)**: bundled definitions are registered
  synchronously. After login, `listModels()` runs outside the transform and its
  validated account inventory is published through `provider.reload` - exact ID
  matching, bundled limits preserved, runtime variants projected. Each probe runs under a
  generation token: a logout, a newer probe, or a retry bumps the generation, and a
  result that arrives for an older generation is discarded instead of overwriting the
  catalog.
- **Provider ownership (AISDK hooks)**: the plugin's `sdk` hook constructs the provider
  from `kiro-acp-ai-provider` with the plugin-supplied settings (identifying itself to
  kiro-cli as `opencode-kiro`) and sets it as the event's SDK, so the Kiro provider is
  always plugin-owned; one instance is cached per distinct settings and shared across
  effort variants. The `language` hook applies each model's positive context limit
  and selected effort as per-model overrides, so discovery cannot split the provider
  cache by changing a context-window map.
- **Effort carrier (`settings.effort`)**: OpenCode overlays the
  selected variant's `settings` onto the model's `settings` and hands them to the
  plugin's `aisdk` hooks as `event.options`; the `language` hook reads
  `event.options.effort` and passes it to the shared provider as a per-model override
  (`languageModel(id, { effort })`). The plugin emits the SDK's own `effort` key (not
  `reasoningEffort`). These variants come from the bundle and runtime discovery, not the host's
  package-keyed protocol map, which has no Kiro or generic `aisdk:` entry.
- **Session affinity & reset (in-SDK)**: the SDK keys kiro-cli sessions off OpenCode's
  session affinity, isolates tool-less utility calls on an ephemeral session, detects
  prompt-history divergence, and starts a fresh kiro session when needed.
- **Credits state**: the SDK reports `credits` / `creditsUnit` in each turn's provider
  metadata; OpenCode persists them key-unwrapped on message part state
  (`part.state.credits`, `part.state.creditsUnit`), and the TUI plugin sums them per
  assistant message (deduped across parts).
- **Stall notice and metadata**: the SDK emits the live transcript notice as a
  reasoning fragment, with a short reason in its closing line when available (see
  [Slow responses](#slow-responses)). A stalled turn's final text or reasoning part
  carries `status` (`{ stalledMs, hint?, reason? }`) in provider metadata for other
  consumers, even with `live: "off"`. The TUI credits surfaces do not render `status`.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `kiro-cli is not installed` during auth | Install kiro-cli from <https://kiro.dev/docs/cli/> and ensure it is on `PATH` for the opencode process. |
| Auth times out after ~120s | Complete the browser login faster, or run `kiro-cli login` yourself, then re-run `opencode auth login` (fast path). |
| Kiro shows connected but prompts fail with Not logged in | The next Kiro turn offers to reconnect once the login check detects the logout (checks pause for 60 seconds after an authenticated result; see [Logged out of Kiro CLI](#logged-out-of-kiro-cli)). To reconnect now, use `/connect` > **Kiro** > **Add account**, then **Kiro CLI Login**. You can also run `kiro-cli login` first, then use `/connect`. Not-logged-in failures are not retried. |
| No credits line / credits stay 0 | Credits appear after the first **completed** kiro turn; cancelled turns and turns without usage state contribute nothing. Check the plugin is active (no stray `"-kiro"` directive — note that directive residue can persist on a reused data dir). |
| Credits surfaces never appear | The host discovers the `./tui` export from the same `plugins` entry - no separate TUI config exists. Check the entry, the built server/TUI files, and host load errors, then restart opencode. For `name@file:` tarball installs, a contained per-slot error notice instead of the credits views is the known colon-path caveat; use an absolute built `dist/` directory or a registry install. |
| `kiro` provider not showing in `opencode models` | Connect Kiro with `opencode auth login` first; bundled definitions do not bypass the host's connection requirement. Discovery may then remove models unavailable for that account. A failed probe retains the last valid inventory and retries automatically; see the server's `[opencode-kiro]` diagnostics. Logging in again starts a fresh probe. |
| Spinner with no output for a long time | Kiro may be overloaded and kiro-cli may be retrying. After 10 seconds a collapsed reasoning block says that there is no output yet, if the TUI shows thinking; it names a reason such as `ModelOverloaded` when kiro-cli logged one (see [Slow responses](#slow-responses)). kiro-cli's own errors are in `kiro.log` under `~/.kiro/logs/` on v3, and in `kiro-log/kiro-chat.log` in your temp directory (`$XDG_RUNTIME_DIR` on Linux when set) on v2. If the model list is missing too, look for `[opencode-kiro]` lines in the server log. |
| Local plugin does not load | Run `npm run build` and configure the absolute `dist/` directory path, not the package root or a direct `.js` file. The host resolves `server.js` and `tui.js` inside that directory; both entry modules export their own ids. |
| Provider visible but runs fail | The provider can be selectable before any credential exists. Run `opencode auth login` first. |
| Worked yesterday, broken today | 0.5.2 targets OpenCode 2 stable 2.0.x and is tested on 2.0.29; later releases are not guaranteed to work (see [Compatibility](#compatibility)). If your OpenCode build moved past the tested SHA, the v2 plugin surface may have changed underneath it. Another possible cause is an **unpinned** `plugins` entry: the host checks unpinned specs (bare, tag or range) for newer versions in the background and marks them outdated; it installs an update only when you trigger one (or after the cache is cleared), which can move the plugin off the tested build. An exact version is never re-resolved - pin the exact `opencode-kiro@0.5.2` spec for reproducible installs. |

## Legacy: v1 / OpenCode v1 users (`0.4.0`)

`opencode-kiro@0.4.0` is the supported stable line for OpenCode
v1 (`opencode >= 1.16.0`). It uses the v1 contract throughout: singular `plugin`
arrays in `opencode.json` and `tui.json`, the `opencode plugin opencode-kiro`
installer, and `part.metadata.kiro` credits. Its full documentation is the README at
the [`v0.4.0` tag](https://github.com/NachoFLizaur/opencode-kiro/tree/v0.4.0).
Do not install `0.5.2` into an OpenCode v1 setup.

## Development

```bash
npm install
npm run typecheck   # tsc --noEmit
npm run build       # tsup builds dist/server.js + dist/tui.js (+ d.ts)
npm test            # vitest
```

## License

[MIT](./LICENSE) © Nacho F. Lizaur
