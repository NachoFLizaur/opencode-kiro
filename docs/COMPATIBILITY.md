# Compatibility

`opencode-kiro` `0.6.4` is tested against OpenCode 2 stable
`2.6.7`. OpenCode v1 users should pin `opencode-kiro@0.4.0`.
This file records the pins; the same values are asserted against
`package.json` by `test/scaffold.test.ts`.

## Tested OpenCode release

| Item | Value |
|---|---|
| Tested OpenCode commit (`v2.6.7` tag) | `e78283a2217c8c7501c5b45a4687ab1781f8e8c2` |
| Package version | `0.6.4` |

0.6.4 targets OpenCode 2 stable with the provider-domain plugin contract and
`@opencode/cli@2.6.7` as the reference host. Hosts older than 2.0.4, including the former-scope
CLI build `0.0.0-beta-19271`, are not supported; use `opencode-kiro@0.5.0-beta.5`
there. There is no `engines.opencode` constraint.

0.6.4 is checked with kiro-cli 3.14.0, and also with OpenCode 2.7.0: messages, tools, PDFs,
images, a restart, the credits and deleting a chat on v3, and a tool call and deleting a chat
on v2. Development builds of 0.6.0 were also checked with OpenCode 2.5.1. 0.5.1 and 0.5.2 were
tested on 2.0.29.

## Exact pins (v2-sensitive dependencies)

| Package | Pinned version | Where |
|---|---|---|
| `@opencode/plugin` | `2.0.20` | devDependencies (exact; types and tests only); no peer dependency |
| `@opentui/solid` | `0.9.19` | devDependencies (exact); optional peer `*`; bundler-external, never bundled |
| `solid-js` | `1.9.21` | devDependencies (exact); optional peer `*`; bundler-external, never bundled |
| `kiro-acp-ai-provider` | `4.2.2` | dependencies (exact) |

## Development pins and host compatibility

The exact development pin `@opencode/plugin` `2.0.20` is for types and tests only.
No peer dependency is declared for it because the host supplies the plugin API at runtime.
0.6.4 targets OpenCode 2 stable and is tested on 2.6.7;
later releases are not guaranteed to work.
`@opentui/solid` and `solid-js` are exact development pins and optional peers, so installing
the plugin doesn't install them: inside OpenCode the TUI uses OpenCode's own OpenTUI and
Solid, because its loader redirects these imports. The peer range is `*`: any version in your
project is accepted, because OpenCode uses its own copies. `kiro-acp-ai-provider` is an exact
dependency pin. The pinned versions never use dist-tags or `^`/`~`/`*` specifiers.

## Host contract

Discovery registers `provider.transform` and requests `provider.reload`; it does not
use the removed catalog domain or register a model transform. The host discovers
the TUI from the package's `./tui` export, so one `plugins` entry loads both halves.
For local development, configure the absolute built `dist/` directory instead;
the host resolves its `server.js` and `tui.js` entrypoints.

Options are honored for configured plugins from npm specs and local directory
specs. Bundled or built-in loads receive `{}` and use the defaults. Host variant
generation uses the package-keyed protocol map in `packages/core/src/variant.ts`,
which has no Kiro or generic `aisdk:` entry; runtime effort enrichment stays with
the plugin.

## What each version provides

| Feature | Plugin | OpenCode | `kiro-acp-ai-provider` |
|---|---|---|---|
| `engine` option, v3 by default with fallback to v2, engine notice | 0.6.0 or later | 2.0.4 or later | 4.0.0 |
| Interrupting an OpenCode session stops its Kiro turn | 0.6.0 or later | 2.0.21 or later | 4.0.0 |
| A tool call that Kiro cancels stops the OpenCode run | 0.6.0 or later | a version with plugin tool hooks and session interrupt | 4.0.0 |
| Bundled models, first messages wait for startup | 0.6.0 or later | 2.0.4 or later | any |
| Stall notice as a line in the TUI instead of a reasoning block | 0.6.2 or later | tested on 2.6.7 | 4.2.0 |
| PDF input on the v3 engine | 0.6.1 or later | tested on 2.6.7 | 4.1.0 |
| Kiro API key, pasted or from `KIRO_API_KEY` | 0.6.3 or later | 2.0.4 or later | 4.2.1 |
| Deleting a chat also deletes its Kiro sessions | 0.6.4 or later | 2.0.4 or later | 4.2.2 |

The plugin pins `kiro-acp-ai-provider` `4.2.2` exactly, so a normal install includes it.
OpenCode 2.0.0 to 2.0.3 lack the provider API that the plugin uses.

Interrupting a turn while a tool runs was tested on OpenCode 2.6.7 with kiro-cli 3.13.0,
on both engines, with SDK 4.0.0.

## Engine behavior with SDK 4

Unset means the SDK default: v3 with automatic v2 fallback. The SDK chooses at startup,
without a prompt, and never mid-conversation; a fallback gives one warning per process
with the cause. Explicit v2 forces v2. Explicit v3 refuses with the named cause when it
cannot run. Refused engines and agent-mode errors are not retried.

The engine is written to the server log and shown in the TUI as a 5-second toast, or a
10-second warning for a fallback. It is not a permanent status line or a transcript
message.

The plugin never passes `trustAllTools`. With SDK 4 only calls to the session's own
OpenCode tools are approved, once per call, on both engines.

A message waits up to 60 seconds for Kiro to start, plus up to 5 seconds for a last
account check. The TUI shows `Kiro is starting…` until the wait ends. Interrupting drops a
waiting message. OpenCode's toast API can only show a toast, not clear or change one, so a
hovered toast can delay the next one. `opencode run` shows the wait only in the server log.
After a switch between a login and an API key, or between two keys, the first message may wait up
to 15 seconds for a running answer and up to 15 more for the old Kiro process to end.

OpenCode 2.6 and later lowers the context limit of large Claude models to 432,000 for its
own compaction. Token counts for bundled models still use Kiro's real window.

OpenCode has no per-call stop for plugins, so a tool call that Kiro cancels stops the
whole run. Calls cancelled before they start are refused (newest 1024). A tool must honor
its abort signal to stop its own work.

## Verifying your install

1. Pin the plugin spec in your OpenCode config for reproducible installs. The host
   checks unpinned specs (bare, tag or range) for newer versions in the background
   and marks them outdated; it installs an update only when you trigger one (or
   after the cache is cleared). An exact version is never re-resolved:

   ```json
   { "plugins": ["opencode-kiro@0.6.4"] }
   ```

2. Check the host version with `opencode --version` (or the executable your OpenCode
   2 host installs, such as `opencode2`). The reference package is `@opencode/cli@2.6.7`, which
   reports `opencode v2.6.7`. For a source-built host, run `git rev-parse HEAD`
   in its checkout and compare it with the `v2.6.7` tag commit above.
   0.6.4 targets OpenCode 2 stable, but later releases than the tested
   2.6.7 are not guaranteed to work.
3. Confirm the installed `kiro-acp-ai-provider` matches the pin table, from the latest
   numeric cache generation's root. OpenCode 2 caches npm plugins under
   `${XDG_CACHE_HOME:-$HOME/.cache}/opencode/npm/<name>@<spec>/<generation>/`,
   with the installed package in that generation's `node_modules/<name>`.
   Run `npm ls` from the generation's root, not `node_modules/opencode-kiro`:

   ```bash
   ( G="${XDG_CACHE_HOME:-$HOME/.cache}/opencode/npm/opencode-kiro@0.6.4"; N="$(ls "$G" 2>/dev/null | grep -E '^[0-9]+$' | sort -n | tail -1)"; [ -n "$N" ] && cd "$G/$N" && npm ls kiro-acp-ai-provider ) || echo "no cached generation found"
   ```

   `npm ls` may report unrelated tree warnings; only the version number matters.

If the version differs, remove the cached plugin and reinstall with the exact spec.
See [CHANGELOG.md](../CHANGELOG.md) for what each release changed.
