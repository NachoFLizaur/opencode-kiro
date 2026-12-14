# Compatibility

`opencode-kiro` `0.5.2` is tested against OpenCode 2 stable
`2.0.29`. OpenCode v1 users should pin `opencode-kiro@0.4.0`.
This file records the pins; the same values are asserted against
`package.json` by `test/scaffold.test.ts`.

## Tested OpenCode release

| Item | Value |
|---|---|
| Tested OpenCode commit (`v2.0.29` tag) | `042d0832f5f3a73eaa039a58a7d565776f6d4290` |
| Package version | `0.5.2` |

0.5.2 targets OpenCode 2 stable 2.0.x with the provider-domain plugin contract and
`@opencode/cli@2.0.29` as the reference host. Older hosts, including the former-scope
CLI build `0.0.0-beta-19271`, are not supported; use `opencode-kiro@0.5.0-beta.5`
there. There is no `engines.opencode` constraint.

0.5.0 was also checked by hand on 2.0.20 and 2.0.22.

## Exact pins (v2-sensitive dependencies)

| Package | Pinned version | Where |
|---|---|---|
| `@opencode/plugin` | `2.0.20` | devDependencies (exact; types and tests only); no peer dependency |
| `@opentui/solid` | `0.5.12` | dependencies (exact; bundler-external, never bundled) |
| `solid-js` | `1.9.12` | dependencies (exact; bundler-external, never bundled) |
| `kiro-acp-ai-provider` | `4.0.0` | dependencies (exact) |

## Development pins and host compatibility

The exact development pin `@opencode/plugin` `2.0.20` is for types and tests only.
No peer dependency is declared because the host supplies the plugin API at runtime.
0.5.2 targets OpenCode 2 stable 2.0.x and is tested on 2.0.29;
later releases are not guaranteed to work.
`@opentui/solid` peers an exact `solid-js` version, so both stay pinned;
`kiro-acp-ai-provider` also keeps an exact dependency pin. No dist-tags or
`^`/`~`/`*` specifiers are used for these packages.

OpenTUI 0.5.12 (`@opentui/core`, pulled in by `@opentui/solid`)
declares `node >=26.4.0`. An installer with `engine-strict` enabled refuses it
on an older Node version.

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

## Engine selection and required SDK

Releases after 0.5.2 accept `engine: "v2"` or `engine: "v3"`; invalid values produce one
diagnostic and are ignored as unset. Explicit choices reach the provider even when discovery is disabled,
pending or unavailable. Unset means the SDK default: v3 with automatic v2 fallback
in SDK 4.0.0. Discovery uses the resolved engine after prompt-free startup, or the
explicit option. Status feature checks remain defensive; older SDKs are not supported.

The SDK falls back only at startup, never mid-conversation, with one warning per
process naming the cause. Explicit v2 forces v2; explicit v3 refuses with the named
cause when it cannot run, rather than falling back. Compatibility refusals and
agent-mode policy errors are not retried.

The active engine and fallback reason are logged and sent through read-only RPC
to the TUI, without reloading integration or provider definitions. Bundled model
routes and settings are published before discovery; requests wait for startup
and the account inventory without creating a second chat provider. Engine-probe
and discovery clients remain separate, short-lived clients as before.
OpenCode 2.5.1's `ui.toast.show` supports an informational
5-second engine toast or a 10-second fallback warning. Unchanged status is not
repeated; this is not a permanent status line or a transcript message. The full
reason remains in the server log. With discovery disabled, the main client's
first successful startup supplies the status. If status is unavailable or not
ready, the plugin makes no resolved-engine claim.

Startup waiting is bounded to 60 seconds per consumed request. A lazy outer
stream lets reader cancellation discard a queued request even though OpenCode
2.5.1 does not supply an abort signal to the custom model call. After about one
second, one server log line and a three-second `Kiro is starting…` toast report
the wait. The known engine toast is shown again when waiting ends. The public
toast API has no clear/update method and can queue a new toast when hovered;
visual replacement is best effort. Attached headless `run` does not automatically
render the server log line; enabled server logs remain the diagnostic channel.

**Required SDK:** `kiro-acp-ai-provider` is pinned to exactly `4.0.0`.
SDK 4.0.0 supplies the v3 default, `getClient().getEngineStatus()` and
`onToolCallCancelled()`. The plugin package version is unchanged.

The plugin omits `trustAllTools` for the default, explicit v3 and explicit v2.
In SDK 4.0.0, that flag has no effect with a configured agent on v2, and
the SDK's own-bridge one-time approvals also apply after automatic v2 fallback.
Omitting the flag changes no configured-agent permission behavior there and avoids
the v3 ignored-option warning.

SDK-originated tool cancellation uses `execute.before` / `execute.after` call IDs
to interrupt the owning OpenCode session with `session.interrupt`. OpenCode 2.5.1
does not expose a per-call stop method to a server plugin: this stops the run,
not just that tool. Early cancellation IDs refuse dispatch while retained (newest
1024). Missing SDK hooks disable forwarding; missing host hooks or interrupt API
are logged. Tools must honor their abort signals to stop external work.

## Verifying your install

1. Pin the plugin spec in your OpenCode config for reproducible installs. The host
   checks unpinned specs (bare, tag or range) for newer versions in the background
   and marks them outdated; it installs an update only when you trigger one (or
   after the cache is cleared). An exact version is never re-resolved:

   ```json
   { "plugins": ["opencode-kiro@0.5.2"] }
   ```

2. Check the host version with `opencode --version` (or the executable your OpenCode
   2 host installs, such as `opencode2`). The reference package is `@opencode/cli@2.0.29`, which
   reports `opencode v2.0.29`. For a source-built host, run `git rev-parse HEAD`
   in its checkout and compare it with the `v2.0.29` tag commit above.
   0.5.2 targets OpenCode 2 stable 2.0.x, but later releases than the tested
   2.0.29 are not guaranteed to work.
3. Confirm the installed pins match this table from the latest numeric cache
   generation's root. OpenCode 2 caches npm plugins under
   `${XDG_CACHE_HOME:-$HOME/.cache}/opencode/npm/<name>@<spec>/<generation>/`,
   with the installed package in that generation's `node_modules/<name>`.
   Run `npm ls` from the generation's root, not `node_modules/opencode-kiro`:

   ```bash
   ( G="${XDG_CACHE_HOME:-$HOME/.cache}/opencode/npm/opencode-kiro@0.5.2"; N="$(ls "$G" 2>/dev/null | grep -E '^[0-9]+$' | sort -n | tail -1)"; [ -n "$N" ] && cd "$G/$N" && npm ls kiro-acp-ai-provider @opentui/solid solid-js ) || echo "no cached generation found"
   ```

   `npm ls` may report unrelated tree warnings; only the three version numbers matter.

If a dependency version differs, remove the cached plugin and reinstall with the exact spec.
See [CHANGELOG.md](../CHANGELOG.md) for what each release changed.
