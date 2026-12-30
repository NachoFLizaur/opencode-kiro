# opencode-kiro

> **0.6.x is the stable OpenCode 2 line**, tested on **2.6.7**; 0.6.4 also works on **2.7.0**. The oldest version that works is 2.0.4.
> **OpenCode v1 users should pin `opencode-kiro@0.4.0`.**
> See [docs/COMPATIBILITY.md](./docs/COMPATIBILITY.md) for exact pins and the tested OpenCode SHA.

The ACP-compliant [Kiro](https://kiro.dev) plugin for [opencode](https://opencode.ai).

The plugin supplies:

- **Auth** through the official `kiro-cli`: it registers the `kiro` integration with two
  ways to connect, **Kiro CLI Login** and **API key** (`opencode auth login`), and reads
  `KIRO_API_KEY`
- **Models at startup**: 29 bundled Kiro models supply routes before discovery.
  After auth, Kiro's live account inventory replaces that list and supplies its
  runtime reasoning-effort variants
- **Provider ownership**: an AISDK hook constructs the provider from
  [`kiro-acp-ai-provider`](https://www.npmjs.com/package/kiro-acp-ai-provider) with the
  right options (`cwd`, `agent`, `mcpTimeout`, `engine`, `stall`) and per-model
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

This release is tested against **OpenCode 2 stable 2.6.7**:

| Item | Value | Notes |
|---|---|---|
| Tested OpenCode commit (`v2.6.7` tag) | `e78283a2217c8c7501c5b45a4687ab1781f8e8c2` | |
| `@opencode/plugin` | `2.0.20` | devDependencies (exact; types and tests only); no peer dependency |
| Package version | `0.6.4` | |

Full pin table and verification steps: [docs/COMPATIBILITY.md](./docs/COMPATIBILITY.md).
**Targets OpenCode 2 stable**, with `@opencode/cli@2.6.7` as the reference host and
kiro-cli 3.14.0. Development builds of 0.6.0 were also checked with OpenCode 2.5.1. Later
releases are not guaranteed to work. OpenCode supplies the plugin API, OpenTUI and Solid at
runtime, so installing the plugin doesn't install them. The plugin API is not declared as a peer
dependency; `@opentui/solid` and `solid-js` are optional peers.
Hosts older than 2.0.4, including build `0.0.0-beta-19271` from the
former CLI package scope, are **not supported by 0.6.4**; use
`opencode-kiro@0.5.0-beta.5` on those hosts. There is no `engines.opencode` constraint.

## Prerequisites

| Requirement | Notes |
|---|---|
| [kiro-cli](https://kiro.dev/docs/cli/) | Must be installed in a directory that `PATH` lists by its absolute path; the project and its `node_modules/.bin` are skipped. Needs a Kiro subscription / AWS Builder ID account, or an [API key](#api-key) of a paid plan |
| [Node.js](https://nodejs.org) `>= 20` | Enforced via `engines.node`. |
| OpenCode 2 stable, tested on 2.6.7 | Later releases are not guaranteed to work. See [Compatibility](#compatibility) for the reference host and development pin. This release does not support OpenCode v1. |

## Install and configure

**One config entry — that's the whole setup.** Add the package to the **`plugins`**
array (plural) of your OpenCode config. That is any `opencode.json` or `opencode.jsonc`
(or `.opencode/opencode.json`) found walking up from the project directory, or the
global `~/.config/opencode/opencode.json`:

```json
{
  "plugins": ["opencode-kiro@0.6.4"]
}
```

> ⚠️ **Always pin the exact version, as above.** This keeps installs reproducible.
> The host checks unpinned specs (bare, tag or range) for newer versions in the
> background and marks them outdated; it installs an update only when you trigger
> one (`opencode2 plugin update`, or the update action in the TUI Plugins dialog)
> or after the cache is cleared. An exact version is never re-resolved.
> Use the exact `opencode-kiro@0.6.4` spec.

The object form pins the same version and takes the plugin options described in
[Plugin options](#plugin-options):

```json
{
  "plugins": [
    {
      "package": "opencode-kiro@0.6.4",
      "options": {}
    }
  ]
}
```

This loads the server entry (`./server` export): auth, model discovery, and provider
ownership. The host **discovers the TUI half from the package's `./tui` export** -
the sidebar credits box and the prompt footer credits chip appear with no further
configuration. **No `cli.json` TUI entry is needed.**

### Upgrading from 0.5.x

Kiro no longer loads the project's `.kiro` configuration: steering, skills, agents,
`mcp.json` and hooks. This applies to both engines, and there is no message about it.

- Put project instructions in `AGENTS.md` or OpenCode's `instructions` setting.
- Add MCP servers to your OpenCode config.

Kiro now runs on its v3 engine by default; see [Engines](#engines). All changes are in the
[changelog](https://github.com/NachoFLizaur/opencode-kiro/blob/main/CHANGELOG.md).

### Plugin options

All options are optional and apply to configured plugins from npm or a local
directory; omit the `options` object entirely to get the defaults.

| Option | Type | Default | Meaning |
|---|---|---|---|
| `agent` | string | `"opencode"` | Name of the private Kiro agent the plugin runs. It does not select one of your own kiro-cli agents. |
| `mcpTimeout` | number | `45` | Longest time one tool call may run, in **minutes**. When it expires, the whole OpenCode run stops; see [Interrupting a turn](#interrupting-a-turn). |
| `discover` | boolean | `true` | Set `false` to skip the model check at startup. A later login or credential change still starts one, and messages may wait for it. |
| `engine` | `"v2"` or `"v3"` | SDK default | Since 0.6.0. Omit it to let the SDK choose: v3, with automatic fallback to v2. An invalid value is ignored with one log line. See [Engines](#engines). |
| `stall` | object | `{ "afterMs": 300000, "live": "tui" }` | Stall notice for turns that wait for the model. It appears when Kiro reports a problem, otherwise after `afterMs` milliseconds of silence (`0` disables stall detection entirely, including Kiro's reports); `live` is `"tui"` (one line above the prompt in the TUI; a reasoning block in the transcript where no TUI shows it), `"reasoning"` (always the block, visible only when thinking is shown) or `"off"` (no notice; metadata still emitted for other consumers). See [Slow responses](#slow-responses). |

```json
{
  "plugins": [
    {
      "package": "opencode-kiro@0.6.4",
      "options": {
        "agent": "opencode",
        "mcpTimeout": 45,
        "discover": true,
        "stall": { "live": "tui" }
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
must be exactly `"tui"`, `"reasoning"` or `"off"`. An invalid member is dropped while the valid
one is kept, and an object with nothing valid left counts as omitted (defaults apply).
Otherwise it replaces the whole `stall` of the Kiro provider settings, including its `afterMs`.

> **Options are honored for configured plugins: npm specs and local directory specs.**
> The host passes `options` for both `"package": "opencode-kiro@0.6.4"` and
> `"package": "/absolute/path/to/opencode-kiro/dist"`. Configured `name@file:` tarball
> installs also receive options. Bundled or built-in plugin loads receive `{}`, so
> **the defaults always apply there** regardless of what you write in `options`.

`engine` and `agent` are read only from these plugin options. Values for them in the
Kiro provider or model settings are ignored. `contextWindows` in those settings is
honored: a positive number for a model ID wins over the context window the plugin would
use for that model.

There is **no `cwd` option**. The workspace for Kiro's sessions is derived
automatically from the OpenCode location the plugin is set up for, once per location;
a user-supplied path could only be less accurate.

A project's own OpenCode config can change these values: it can set Kiro provider settings
such as `cwd` and `env`, and list the plugin again with its own options.

### Engines

> The `engine` option exists since 0.6.0. Choosing an engine, the fallback, the engine
> notice and stopping tools that Kiro cancels need `kiro-acp-ai-provider` 4.0.0 or
> later. This release pins 4.2.2.

v2 is Kiro's previous engine and no longer receives new features. The SDK keeps it as
a fallback for kiro-cli installations that cannot run v3.

- **Unset means the SDK default: v3.** Startup checks whether kiro-cli can run v3,
  without sending a prompt.
- **Automatic fallback:** if kiro-cli cannot run v3, the SDK uses v2 and warns once
  per process with the cause. It never switches engines mid-conversation.
- **`"engine": "v2"`** forces v2. **`"engine": "v3"`** forces v3; if v3 cannot run,
  messages fail with the cause. An explicit v3 never silently falls back.
- **Engine notice:** the server log says `[opencode-kiro] active engine: v3 (default)`,
  or names the engine and the fallback cause. The TUI shows a toast such as
  `Engine v3 (default)` for 5 seconds, or a warning such as
  `Engine v2 (default); fallback: <cause>` for 10 seconds. The same notice is not
  repeated while nothing changes. It is not a permanent status line or a transcript
  message.
- **What the notice reports:** the engine of the running Kiro process. Before one runs,
  it is the engine found by the model check. With `discover: false` it appears after
  the first successful message; if that message used no tools and `engine` is unset, the
  plugin starts one short check about five seconds later. A failed check is repeated
  after a later message, until three in a row have failed. With an API key, `engine` unset and
  `discover` on, it comes with the first message that uses tools. The status is cleared when the
  Kiro process stops.

The plugin never passes `trustAllTools`. With SDK 4, only calls to the session's own
OpenCode tools are approved, once per call, on both engines.

To force v2:

```json
{
  "plugins": [
    { "package": "opencode-kiro@0.6.4", "options": { "engine": "v2" } }
  ]
}
```

### Slow responses

Sometimes Kiro's request to the model pauses, fails or is delayed, and the turn produces no
output for a while - a spinner with nothing behind it. The `stall` option controls how the
plugin surfaces that wait:

- **By default** (`live: "tui"`), the TUI shows one line directly above the prompt as
  soon as Kiro reports a problem, for example
  *"Kiro: the request to the model is delayed - Kiro reports high load."* or
  *"Kiro: the model's response paused - waiting for it to resume."*
  A different report replaces the text, and the line disappears when output resumes or the
  turn ends. It appears in the session that waits, so a subagent's notice is in the
  subagent's session. The transcript stays unchanged.
- **Without a report**, the notice appears only after 300 seconds of silence
  (`afterMs: 300000`): *"Kiro: no output for 300s - still waiting for output."*
  In the TUI line the seconds are updated every `afterMs`; the block gets no new line for that.
  The text changes when kiro-cli logs an error during the silence, for example
  *"Kiro: no output for 600s - kiro-cli logged ModelOverloaded; the model may be
  overloaded and kiro-cli is retrying."* Other errors are named without that guess.
- **Other clients** get the notice as a short reasoning block in the transcript, to which each
  different notice adds a line: the desktop app, the web app, `opencode mini`, ACP clients and
  `opencode run --thinking`. `opencode run` without `--thinking` shows nothing. They get
  no block for a session if a TUI on the same server in which any session of its family (its
  parent sessions and all their subagents) was opened confirms the notice within one second,
  so it must be connected when the stall begins. Requests without tools, such as titles and
  summaries, always use the block.
- **`live: "reasoning"`** always writes that block, also in the TUI. An earlier version of the
  settings example contained this value; remove it to get the line.
- **The block closes** with *"output resumed after Ns"* or *"turn ended after Ns without
  further output"*, followed by the logged reason in parentheses when there is one,
  such as `output resumed after Ns (ModelOverloaded)`. The block is separate from the
  model's own reasoning and text; the answer is unaffected. The TUI shows it
  **collapsed by default (click to expand)**, and only when it shows thinking
  (`session.thinking: "show"` in `cli.json`).
- **`live: "off"`** means no stall UX: neither the line nor the block. Stall metadata is
  still emitted for other consumers.
- **`afterMs: 0`** disables stall detection entirely, including Kiro's reports: no
  notice and no stall metadata. Any other value changes the silence threshold
  (in milliseconds).

```json
{
  "plugins": [
    {
      "package": "opencode-kiro@0.6.4",
      "options": { "stall": { "live": "off" } }
    }
  ]
}
```

Kiro is also silent while it writes a long tool call, such as a large file. On v3 the plugin
cannot tell this from a stall, so a short `afterMs` brings false notices. If your config still
has `"afterMs": 10000`, the old default, remove it. On v2 the limit is at least 10 minutes
while a tool call is written.

v3's reports do not say which turn they mean. If several turns of one kiro-cli process wait
for the model, only the silence threshold applies.

The notice is informational only; it never cancels or retries the turn. The credits
surfaces do not show it. The line needs `kiro-acp-ai-provider` 4.2.0 or later; with an older
version every client gets the block. The texts above are those of 4.2.2.

The logged reason comes from kiro-cli's own log:

- v3: `kiro.log` in the log directory kiro-cli reports, normally
  `~/.kiro/logs/<start time>-<process id>/`.
- v2: `kiro-log/kiro-chat.log` in your temp directory, or in `$XDG_RUNTIME_DIR` on
  Linux when that is set.

### Interrupting a turn

This needs OpenCode 2.0.21 or later. With an older version the plugin still works, but
an interrupted turn may keep running in Kiro.

When you interrupt a session, the plugin stops the open Kiro turn of that session,
including a subagent session. Other sessions keep running. If you already sent a new
message when a late interrupt arrives, the new message is left alone.

It also works the other way: when Kiro cancels a tool call, or `mcpTimeout` expires,
**the whole OpenCode run is interrupted**. OpenCode has no per-call stop for plugins, so
other tools in the same run stop too. If the tool has not started yet, only that call is
refused; the plugin remembers the newest 1024 such calls. A tool that ignores its abort
signal may keep working outside OpenCode.

### Deleting a chat

Deleting a chat in OpenCode also deletes its Kiro sessions from `~/.kiro/sessions`, including
those of its subagents; archived chats keep them. On v3 this needs a kiro-cli that offers
`session/delete`, as 3.14.0 does; with an older one the sessions stay.

Some of the deleted chat's sessions go only after Kiro's next start in their project, with the
first normal chat answer (a title or subagent answer does not count): all of them if Kiro is not
running, those another process or a recent subagent still has open, those in the former folder
of a moved chat, and on v2 those of the running Kiro.

Sessions from before this version, those of chats deleted while OpenCode did not have their
project loaded, and anything another chat or fork still uses stay.

### Disabling

One `"-kiro"` directive in the same `plugins` array disables **everything**: it removes
the server plugin and its discovered `./tui` entrypoint, so the TUI half never
activates either:

```json
{
  "plugins": ["opencode-kiro@0.6.4", "-kiro"]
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
`opencode-kiro@file:/absolute/path/to/opencode-kiro-0.6.4.tgz`, the TUI half does not
load and OpenCode shows a `Plugin failed` notice, because it does not redirect the
plugin's OpenTUI and Solid imports to its own copies there. Credits, the engine notice
and the logout dialog are missing. Login, models and messages work, and so does the rest
of the TUI. Use the absolute `dist/` directory example above or a registry install
(`opencode-kiro@0.6.4`) instead.

For package installs, the host resolves the `./server` and `./tui` exports. Each
entry module exports its own `id`: the server plugin's id is `kiro` and the TUI
plugin's id is `opencode-kiro`. There is no separate TUI directive to manage -
`-kiro` (the server id) is the single kill-switch, and host logs use `kiro` for the
server half and `opencode-kiro` for the TUI half.

## Auth

```bash
opencode auth login
```

Select the **Kiro** integration, then **Kiro CLI Login** or **API key**. In the TUI, `/connect`
offers the same. `KIRO_API_KEY` in the environment of the OpenCode server connects without this step.

**The active Kiro connection in OpenCode decides which account answers:** a stored connection wins
over the variable, and nobody has to log out of kiro-cli, except on Windows (see
[API key](#api-key)).

### Kiro CLI Login

- **Already logged in to kiro-cli**: immediate success; the existing kiro-cli session is reused.
- **Not logged in**: the plugin launches `kiro-cli login`, which opens a browser window.
  Complete the login there; the plugin polls for up to 120 seconds and stores a minimal
  credential record when kiro-cli reports success.

There is no configuration prompt during login; the sidebar and footer credits surfaces
auto-load from the single `plugins` entry.

If the flow times out, authenticate directly with kiro-cli (`kiro-cli login`) and run
`opencode auth login` again; the fast path then completes immediately.

For this login, kiro-cli owns credential storage and refresh: OpenCode stores only a marker, never
real AWS tokens, and the plugin implements no refresh callback.

### API key

Needs plugin 0.6.3 or later. Create a key at <https://app.kiro.dev>, then either:

- **Paste it** with `opencode auth login` or `/connect`.
- **Set `KIRO_API_KEY`** for the OpenCode server, here from a file only you can read. The `env` of
  the Kiro provider settings does not connect.

```bash
KIRO_API_KEY="$(cat /path/to/kiro-api-key)" opencode serve
```

For OpenCode's background service (used by the TUI, and by `opencode run` while it is up), run
`opencode2 service restart` in a shell where the variable is set. Prefer that:
`opencode service set env` saves the key in OpenCode's settings and your shell history. A saved
value wins over the shell's.

GitHub Actions:

```yaml
- uses: actions/checkout@v4
- run: curl -fsSL https://cli.kiro.dev/install | bash
- run: echo "$HOME/.local/bin" >> "$GITHUB_PATH"
- run: npm install -g @opencode/cli@2.6.7
- run: opencode plugin add opencode-kiro@0.6.4
- run: opencode run -m kiro/auto "Summarize this repository"
  env:
    KIRO_API_KEY: ${{ secrets.KIRO_API_KEY }}
```

**Documented by Kiro** ([headless mode](https://kiro.dev/docs/cli/headless/),
[authentication](https://kiro.dev/docs/getting-started/authentication/)): keys are for
non-interactive use such as CI, the browser sign-in for interactive sessions. They need a paid plan,
and an administrator may have to allow them.

**Observed with kiro-cli 3.14.0, not promised by Kiro:** it also takes the key over ACP, which this
plugin uses, on both engines, and so for the TUI too.

- **macOS and Linux:** to keep it from a stored login, kiro-cli gets its own private directory,
  `opencode-kiro/api-key-home` under `$XDG_DATA_HOME` or `~/.local/share` (about 90 MB on macOS with
  the v2 engine). The plugin never writes the key there. Delete it only while OpenCode is not
  running. Settings and sessions stay in `~/.kiro`. On macOS, a kiro-cli behind a version manager's
  shim may not start with a key.
- **Windows** (not tested): no such separation is known. If kiro-cli is logged in, messages are
  refused with instructions.
- **Before each message** the plugin checks that kiro-cli would not use a stored login, usually in
  less than half a second. A rejected key usually fails it at once with
  `Kiro did not accept the API key`; if Kiro does not say so, `Kiro sent no model list` appears and
  it is tried again.

**Hidden from tools:** OpenCode's shell commands (also `!`) and local MCP servers do not see
`KIRO_API_KEY`, also with a login connected. For an MCP server, set it in that server's
`environment`: `"KIRO_API_KEY": "{env:KIRO_API_KEY}"`. For a command, use a separate terminal or let
it read the key from a file. Limits: [SECURITY.md](./SECURITY.md#api-keys).

**Upgrading from 0.6.2 or older:** the hiding is new. A **Kiro CLI Login** connection made with only
`KIRO_API_KEY`, without a kiro-cli login, now fails with `Not logged in`; remove it once with
`opencode auth logout`.

### Switching and removing connections

`/connect` and `opencode auth switch kiro` select another stored connection. Between a login and a
key, or two keys, no restart is needed and the conversation keeps its history. The first message
waits up to 15 seconds for an answer still running on the old account and is refused after that;
then up to 15 seconds for the old Kiro process to end. After `opencode auth logout` of the active
connection another stored one becomes active, otherwise `KIRO_API_KEY`.

### Using another Kiro account

kiro-cli has a single login, and every **Kiro CLI Login** connection uses it. Choosing another one
of them in OpenCode does not change that login. To switch, run `kiro-cli logout` and `kiro-cli login`,
restart the process that runs the plugin, and send the message again. If the TUI uses
OpenCode's shared background service, run `opencode2 service restart`; otherwise restart
OpenCode itself or the external server it is connected to. Without a restart, the model
list may still be the old account's, and a Kiro process that is already running may keep
the old login.

### Logged out of Kiro CLI

This applies only while a **Kiro CLI Login** connection is active; API keys are never checked for a
logout or removed.

If you run `kiro-cli logout` while OpenCode is open, the plugin checks kiro-cli's login
state on the next Kiro turn, not when you select a model. These are fresh checks, at
most once per 60 seconds per project location while authenticated. If you send within
60 seconds of an authenticated check, no new check runs; the logout is noticed on the
next Kiro turn after that window expires. It counts only if kiro-cli is logged out both in the
server's own environment and with the `env` of the Kiro provider settings of every open project.

The first definitive logged-out result shows a confirm dialog titled **"Kiro CLI is
logged out"** with the message **"Reconnect now?"**. If a stored API key or `KIRO_API_KEY` takes
over, it says **"OpenCode uses your Kiro API key from now on. Log in to Kiro CLI again instead?"**:

- **Confirm** removes the stored **Kiro CLI Login** connections and opens the connect dialog.
- **Cancel or dismiss** does nothing immediately and defers reconnecting. A follow-up
  check runs about 6 seconds after the first logged-out result. If it also reports
  logged out, the stale login connections are removed automatically, even if you cancelled.
  Without an API key, Kiro models then disappear until you reconnect through `/connect`.
  The dialog is not shown again for the same logout. A TUI you open only after that check
  asks before it removes anything.
- **An inconclusive check** (kiro-cli timed out or gave no answer) never removes the
  connection. An inconclusive follow-up is tried once more about 6 seconds later, but not
  if kiro-cli is missing or cannot be started; without a clear result, the connection stays in
  place unless you confirm the dialog or a later Kiro turn's check confirms the logout.
  Logging back in before confirmation stops the automatic removal once an authenticated
  check succeeds.

A message that fails because kiro-cli is logged out is not retried. While Kiro is still
connected in OpenCode, run `kiro-cli login` in a terminal and send the message again.
If the connection was removed, use `/connect`, select **Kiro**, and choose
**Add account** / **Kiro CLI Login**.

## Models

The plugin bundles 29 Kiro models with context and output limits, modalities and effort
variants, so they are available at once, even without a models.dev catalogue. An
existing `kiro` entry in a local catalogue is replaced; its provider settings are kept.

Once Kiro is connected, its list for your account decides:

- Bundled models that are not in the list are removed. An empty list removes all of them.
  Models named in your own OpenCode config stay listed, even if your account lacks them.
- New model IDs are added with OpenCode's default output limit and a context limit of
  199,999 tokens as a placeholder. A limit you configure for such a model is used instead.
- Known models keep their bundled limits. When Kiro reports effort levels for a model,
  they replace the bundled ones.
- OpenCode 2.6 and later lowers the context limit of large Claude models to 432,000 for its
  own compaction, and a limit in your config changes it too. For bundled models the plugin
  still tells the SDK Kiro's real window, so token counts stay right. OpenCode 2.6 then
  compacts a large Claude conversation at about 367,000 tokens, and its percentage refers to
  its own limit; to use more of Kiro's window, set `limit.context` for that model under
  `providers.kiro.models` in your OpenCode config.
- If the list cannot be read, or contains an ID twice, the last good list stays.

### While Kiro is starting

With discovery on, the first messages wait until the plugin knows the engine and your
model list. They are then sent once, in order. Starting the v3 engine can take clearly
longer than starting v2. After about one second the TUI shows `Kiro is starting…`
until the wait ends, and the server logs one line. The engine notice then replaces it; if
none follows, it disappears within 15 seconds. `opencode run` shows it only in the server
log. Interrupting a session drops its waiting messages, also while kiro-cli is just
starting; they are not sent later. A title request is dropped too and made again with the
next message.

- **A message waits up to 60 seconds.** Without any answer from Kiro by then, it fails
  and is not sent. If a check failed for a temporary reason in the meantime, the message
  is sent without a model list and Kiro checks the model. Before that, the plugin checks
  once more that the same Kiro connection is selected, which can add up to 5 seconds.
- **Final failures end the wait at once.** kiro-cli is missing or logged out, the API key is
  refused, or the engine cannot run: all waiting messages fail with that cause. The next
  message starts a fresh check, so a login or install in a terminal works without `/connect`. If only
  kiro-cli is missing, messages of a provider with its own `env` setting are still sent.
- **Selecting another Kiro connection in OpenCode rejects waiting messages** with
  `The Kiro connection selected in OpenCode changed during startup; send this message again.`
  The model list is dropped at once; the bundled models fill in until the new list arrives.
  Between two **Kiro CLI Login** connections this does not change the Kiro account; see
  [Using another Kiro account](#using-another-kiro-account).
- **A model missing from your account's list** fails by name.

Once a list is known, later checks do not pause messages, unless the connection changes or
a check ends in a final failure. `discover: false` skips only the check at startup, so
the first messages do not wait. A later login or credential change still starts a check,
and messages may wait for it.

### Failures and retries

**Model check.** Each attempt has 60 seconds. Only temporary failures are retried, after
5, 20 and 60 seconds. When the retries are used up, the last list stays; without one,
messages are sent and Kiro checks the model. The next check then starts with the next
login or credential change, or after a restart. Final failures are not retried on a timer.

**Messages.** OpenCode retries failed messages itself. The plugin stops those retries when
another attempt cannot help:

- kiro-cli is missing or not logged in
- the API key is blank or cannot be read, or Kiro refuses it or its account
- with an API key, kiro-cli would use a stored login, or its private directory cannot be used
- the engine cannot run (`Kiro v3 unavailable`, `Kiro v2 unavailable`,
  `No supported Kiro engine`)
- Kiro did not activate the configured agent safely, or a session reached its recovery limit
- Kiro does not know the model ID
- the conversation is too large to send to Kiro again
- the message was refused while waiting: timeout, failed login check, shutdown,
  another selected connection, an answer still running on the account used before, or a model
  your account does not have

For every other error, OpenCode decides. That includes `Kiro sent no model list` and, with an API
key, a login check that got no answer.

**Diagnostics.** Each failed check is logged with an `[opencode-kiro]` prefix. You see it in
`opencode serve` output, or from the TUI with `OPENCODE_PRINT_LOGS=1`.

Credential updates of other integrations are ignored. Older OpenCode versions do not say
which integration changed; there, every update causes one extra check.

### Listing models and choosing effort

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

### PDFs

PDFs you attach, and PDFs a tool such as `read` opens, go to Kiro directly. This needs the
v3 engine and `kiro-acp-ai-provider` 4.1.0 or later.

- **Models with PDF input:** all bundled Claude and GPT models, and Grok 4.7.
- **Models without:** Ergo, Kimi, DeepSeek, GLM, MiniMax and Qwen, and models the plugin does
  not bundle. `auto` has it switched off, because it can pick a model that cannot read PDFs.
- **Size:** 4.5 MB per PDF, 5 PDFs per message, and about 19 MB of PDFs and images together
  per message and per Kiro session. When a session would get over that, the SDK starts a new
  one with the conversation as text. Older PDFs are then no longer attached, and the model
  is told to open or attach them again.
- **Pages:** the measured limit is 100 on `gpt-6-luna` and `claude-haiku-4.5`. Expect the same
  for the other GPT models and Claude models with a 200K context window, which were not
  measured. `claude-haiku-5.5` read 600 pages.
- **Cost:** very roughly 1,600 tokens per page on `claude-haiku-5.5` and 4,500 on
  `gpt-6-luna`, for as long as the PDF is in the context. A long PDF can fill the context;
  Kiro then compacts the conversation and drops the PDF.
- **On v2** PDFs are not delivered. With `engine: "v2"` OpenCode tells the model
  "this model does not support pdf input", so the answer may blame the model, but the engine
  is the reason. After an automatic fallback the model is told "Kiro v2 does not support PDFs".

If a PDF is not delivered, for example because it is password-protected, or Kiro rejects it as
damaged or too long, the conversation normally goes on: the answer explains what was wrong.
Sometimes the turn ends with an error instead:

- **`Kiro refused a PDF of this conversation`**: Kiro rejected it after the answer had
  started. OpenCode normally tries again by itself; if not, send the message again. If it
  fails again, remove the message with the PDF or start a new session.
- **`Session recovery limit exceeded`**: the retry without the PDFs failed too. Send the
  message again; if that fails, start a new session.
- **`Input is too long for the selected model`**: the conversation with its PDFs is too large
  for one request. OpenCode normally compacts it and tries again by itself; if the error
  stays, run `/compact` or start a new session with fewer PDFs.

To change the inputs of one model, set them in your OpenCode config. The `input` list replaces
the model's whole list, so leave out `"pdf"` to switch PDFs off. Keep `tools` and `output` as
shown: some older OpenCode versions, such as 2.0.20, need all three.

```json
{
  "providers": {
    "kiro": {
      "models": {
        "<exact-model-id>": {
          "capabilities": { "tools": true, "input": ["text", "image", "pdf"], "output": ["text"] }
        }
      }
    }
  }
}
```

Any `providers.kiro` block makes OpenCode show the Kiro provider even without a login.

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
and unit come from the provider data the host persists on each message part
(`part.native` since OpenCode 2.1, `part.state` on 2.0.x); nothing is hardcoded client-side.
The only configuration needed is the single `plugins` entry from
[Install](#install-and-configure) - the host discovers the TUI half from `./tui`.

The total covers the whole session, also after you reopen it. OpenCode loads only the newest
messages at first, so the plugin reads the older ones from the OpenCode server in the background,
keeps only their credits and shows the total once it is complete. If the host does not allow this
or a request fails, the total covers the messages known so far, at least the loaded ones. After a
failed request the plugin tries again with the next message, after a reconnect, when you scroll up
and when you open the session again.

Durable credits are read straight from host message state (the host persists provider
data on text end). While a turn is still streaming,
credits for just-ended text are picked up live through a transient overlay that works
around a host reducer bug (the live event path still drops provider data, also in
OpenCode 2.6.7); once durable state arrives it is authoritative and nothing is
double-counted. See [CHANGELOG.md](./CHANGELOG.md) for details.

## Known limitations

- If Kiro compacts its own session during a long run of tool calls, OpenCode's
  instructions can be missing for the rest of that turn. They are sent again with the
  next message.
- **Live text credits use a transient overlay.** The durable credits path is fixed
  upstream, but the live `session.text.ended` reducer still drops provider data, also
  in OpenCode 2.6.7, so in-turn updates come from the plugin's transient overlay
  (durable state always wins on reconcile). See
  [Credits in the TUI](#credits-in-the-tui) and [CHANGELOG.md](./CHANGELOG.md).
- **Credits render in the TUI only.** Every other cost surface (ACP clients, web,
  desktop, share pages, CLI cost output) shows $0.00 for Kiro sessions because the
  catalog declares Kiro's per-token `cost` as 0 (subscription-metered, no per-token
  pricing). That is expected, not a defect.
- **`name@file:` tarball installs do not load the TUI half.** OpenCode shows a
  `Plugin failed` notice, and credits, the engine notice and the logout dialog are
  missing. Login, models and messages work. Use the absolute `dist/` directory of a
  repo clone or a registry install.
- **Reduced toast feedback.** Auth-flow feedback is delivered as connect-flow text
  rather than toasts; this plugin's core deliberately does not depend on the churning
  TUI toast API.
- **Tested reference host.** 0.6.4 targets OpenCode 2 stable and is tested
  on 2.6.7; later releases are not guaranteed to work. The host supplies the
  plugin API at runtime, so no peer dependency is declared for it. The exact
  development pin is for types and tests only. See [Compatibility](#compatibility).

## How it works

- **Auth (Integration + Credential)**: the plugin upserts the `kiro` integration with a
  "Kiro CLI Login" OAuth method, an "API key" method and the variable `KIRO_API_KEY`. For the
  login, `verifyAuthAsync` from `kiro-acp-ai-provider` is the
  auth authority (it delegates to kiro-cli without blocking the host's event loop);
  success is stored as a minimal `Credential.OAuth` presence record. Starting a new
  login while one is pending cancels the earlier attempt. A key reaches kiro-cli only through
  the environment of its process.
- **Model discovery (provider transform)**: bundled definitions are registered
  synchronously. Once Kiro is connected, `listModels()` runs outside the transform and its
  validated account inventory is published through `provider.reload` - exact ID
  matching, bundled limits preserved, runtime variants projected. Each probe runs under a
  generation token: a logout, a newer probe, or a retry bumps the generation, and a
  result that arrives for an older generation is discarded instead of overwriting the
  catalog.
- **Provider ownership (AISDK hooks)**: the plugin's `sdk` hook constructs the provider
  from `kiro-acp-ai-provider` with the plugin-supplied settings (identifying itself to
  kiro-cli as `opencode-kiro`) and sets it as the event's SDK, so the Kiro provider is
  always plugin-owned; one instance is cached per account and distinct settings and shared across
  effort variants. The `language` hook applies each model's context window
  (a `contextWindows` entry first) and selected effort as per-model overrides, so discovery cannot split the provider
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
  metadata; OpenCode persists them key-unwrapped on message parts (`part.native`, or
  `part.state` on 2.0.x), and the TUI plugin sums them per
  assistant message (deduped across parts).
- **Stall notice and metadata**: a turn counts as stalled when Kiro reports a problem with
  its request to the model, or after `afterMs` of silence. The SDK reports
  the stall to the plugin, whose server half offers it to connected TUIs. If a TUI in which any
  session of the family was opened confirms it within a second, the transcript stays
  unchanged; otherwise the SDK emits the notice as a reasoning fragment, with a short reason in
  its closing line when available (see [Slow responses](#slow-responses)). A stalled turn's final text or reasoning part
  carries `status` (`{ stalledMs, hint?, reason? }`) in provider metadata for other
  consumers, even with `live: "off"`. The TUI credits surfaces do not render `status`.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `kiro-cli is not installed` during auth | Install kiro-cli from <https://kiro.dev/docs/cli/> and ensure it is on `PATH` for the opencode process. |
| Auth times out after ~120s | Complete the browser login faster, or run `kiro-cli login` yourself, then re-run `opencode auth login` (fast path). |
| Kiro shows connected but prompts fail with Not logged in | Run `kiro-cli login` in a terminal and send the message again; the next message starts a fresh check. If Kiro was disconnected in the meantime, use `/connect` > **Kiro** > **Add account**, then **Kiro CLI Login** (see [Logged out of Kiro CLI](#logged-out-of-kiro-cli)). To use `KIRO_API_KEY` instead, remove the login connection with `opencode auth logout`. These failures are not retried. |
| `Kiro did not accept the API key` | It may be wrong, expired or revoked, or your plan or administrator does not allow it; Kiro does not say which. Check it at <https://app.kiro.dev>, then connect Kiro again, or correct `KIRO_API_KEY` and restart OpenCode. |
| `Kiro sent no model list` | Kiro may be slow or unreachable, so this is tried again. If it stays, check your API key at <https://app.kiro.dev>. |
| `KIRO_API_KEY` is set but not used | A stored connection wins (`opencode auth list`), or the server was started without the variable (see [API key](#api-key)). |
| `No kiro-cli executable on ...` | Install kiro-cli or fix the `PATH` of the OpenCode process. Messages fail at once and are not retried. After an install into a directory already on `PATH`, just send the message again. |
| No credits line / credits stay 0 | Credits appear after the first **completed** kiro turn; cancelled turns and turns without usage state contribute nothing. Check the plugin is active (no stray `"-kiro"` directive — note that directive residue can persist on a reused data dir). |
| Credits surfaces never appear | The host discovers the `./tui` export from the same `plugins` entry - no separate TUI config exists. Check the entry, the built server/TUI files, and host load errors, then restart opencode. If OpenCode shows a `Plugin failed` notice, see the next row. |
| `Plugin failed` notice, and `Cannot find package 'solid-js'` in the log | The plugin is installed from a `name@file:` tarball. OpenCode does not redirect the OpenTUI and Solid imports there, so the TUI half does not load. Use the absolute `dist/` directory of a repo clone or a registry install (`opencode-kiro@0.6.4`). |
| `kiro` provider not showing in `opencode models` | Connect Kiro with `opencode auth login` or `KIRO_API_KEY` first. Models your account does not have are removed after the first check. If a check fails, the last list stays; the cause is in the server's `[opencode-kiro]` log lines. |
| Spinner with no output for a long time | Kiro may be overloaded or retrying, or it is writing a long tool call. A line above the prompt says so as soon as Kiro reports a problem, otherwise after 300 seconds without output; it names a reason such as `ModelOverloaded` when kiro-cli logged one. Other clients, and the TUI with `live: "reasoning"`, have a reasoning block instead, visible only when thinking is shown (see [Slow responses](#slow-responses)). kiro-cli's own errors are in `kiro.log` under `~/.kiro/logs/` on v3, and in `kiro-log/kiro-chat.log` in your temp directory (`$XDG_RUNTIME_DIR` on Linux when set) on v2. If the model list is missing too, look for `[opencode-kiro]` lines in the server log. |
| Local plugin does not load | Run `npm run build` and configure the absolute `dist/` directory path, not the package root or a direct `.js` file. The host resolves `server.js` and `tui.js` inside that directory; both entry modules export their own ids. |
| Provider visible but runs fail | The provider can be selectable before any credential exists. Run `opencode auth login` or set `KIRO_API_KEY` first. |
| Worked yesterday, broken today | 0.6.4 targets OpenCode 2 stable and is tested on 2.6.7; later releases are not guaranteed to work (see [Compatibility](#compatibility)). If your OpenCode build moved past the tested SHA, the v2 plugin surface may have changed underneath it. Another possible cause is an **unpinned** `plugins` entry: the host checks unpinned specs (bare, tag or range) for newer versions in the background and marks them outdated; it installs an update only when you trigger one (or after the cache is cleared), which can move the plugin off the tested build. An exact version is never re-resolved - pin the exact `opencode-kiro@0.6.4` spec for reproducible installs. |

## Legacy: v1 / OpenCode v1 users (`0.4.0`)

`opencode-kiro@0.4.0` is the supported stable line for OpenCode
v1 (`opencode >= 1.16.0`). It uses the v1 contract throughout: singular `plugin`
arrays in `opencode.json` and `tui.json`, the `opencode plugin opencode-kiro`
installer, and `part.metadata.kiro` credits. Its full documentation is the README at
the [`v0.4.0` tag](https://github.com/NachoFLizaur/opencode-kiro/tree/v0.4.0).
Do not install `0.6.4` into an OpenCode v1 setup.

## Development

```bash
npm install
npm run typecheck   # tsc --noEmit
npm run build       # tsup builds dist/server.js + dist/tui.js (+ d.ts)
npm test            # vitest
```

## License

[MIT](./LICENSE) © Nacho F. Lizaur
