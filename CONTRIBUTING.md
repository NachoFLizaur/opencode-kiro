# Contributing to opencode-kiro

Thanks for helping out. This is a small, single-maintainer plugin, so contributions stay lightweight and practical.

## Reporting bugs and requesting features

- Search [existing issues](https://github.com/NachoFLizaur/opencode-kiro/issues) first.
- Open a new issue using the templates:
  - **Bug report** for something broken. Include your opencode, kiro-cli, and opencode-kiro versions plus OS.
  - **Feature request** for an idea or enhancement.
- Blank issues are disabled, please pick a template.

## Dev setup

Requirements: Node.js `>= 20` and npm. A local `kiro-cli` install is needed to exercise the auth flow end to end.

OpenTUI 0.9.19 (`@opentui/core`, pulled in by `@opentui/solid`) declares `node >=26.4.0`, so `npm install` in this repository refuses older Node versions when `engine-strict` is enabled, even though the plugin itself declares `>=20`. Users are not affected: OpenTUI is only a development dependency here.

```bash
git clone https://github.com/NachoFLizaur/opencode-kiro
cd opencode-kiro
npm install
```

## Build, test, typecheck

These map directly to the scripts in `package.json`:

```bash
npm run build       # tsup -> dist/server.js + dist/tui.js (+ d.ts)
npm test            # vitest run (single pass)
npm run test:watch  # vitest (watch mode)
npm run typecheck   # tsc --noEmit
```

Run `npm run typecheck` and `npm test` before opening a PR. All tests must pass.

Changes to models and discovery must keep these rules:

- The bundled models (`models/*.toml`) are published first, before kiro-cli is asked. A `kiro` entry that a local catalogue already has is replaced; only its provider settings are kept.
- The account's list from `listModels` is authoritative. Models it does not contain are removed, unknown ones are added, and IDs match exactly, including case. A successful empty list removes every model.
- A failed check or a list with duplicate IDs keeps the last good list.
- Known models keep their bundled limits and metadata. A nonempty `runtimeEfforts` replaces the bundled effort variants in its order; an empty one keeps them. `baselineEffort`, when present, becomes the model's default effort.
- Only the newest check may publish. A result that arrives after a logout, a connection change or a newer check is dropped.
- Use the provider editor for changes, not a model-domain transform. OpenCode's own variant map (`packages/core/src/variant.ts`) has no Kiro or generic `aisdk:` entry, so effort variants come from this plugin.

Add a focused test next to the existing ones for each change.

## Running the plugin locally against opencode

Use OpenCode 2 stable `@opencode/cli@2.6.7`, the tested reference host for 0.6.1. 0.6.1 targets OpenCode 2 stable and is tested on 2.6.7; later releases are not guaranteed to work. No peer dependency is declared for `@opencode/plugin` because the host supplies the plugin API at runtime. See [docs/COMPATIBILITY.md](./docs/COMPATIBILITY.md) for details. OpenCode v1 users should pin `opencode-kiro@0.4.0`. OpenCode 2 hosts older than 2.0.4, including the former-scope CLI build `0.0.0-beta-19271`, are not supported by 0.6.1; use `opencode-kiro@0.5.0-beta.5` there.

Build first, then reference the absolute built `dist/` directory with ONE `plugins` entry in `opencode.json` (the project's `.opencode/opencode.json` or the global `~/.config/opencode/opencode.json`). The host resolves `server.js` and `tui.js` inside that directory, so the TUI half (sidebar credits box and footer chip) loads from the same entry. For package installs, the host discovers it from the `./tui` export; there is no `tui` property or `cli.json` step. If a `cli.json` `plugins` entry is left over from `0.5.0-beta.1`, remove it:

```bash
npm run build
```

```json
{ "plugins": ["/absolute/path/to/opencode-kiro/dist"] }
```

Use the directory, not the package root or a direct `.js` file; no tarball is required. Configured npm specs and local directory specs both receive `plugins[].options`; bundled or built-in loads receive `{}` and use the defaults. The plugin registers the provider and its bundled models itself, so no custom catalog is needed. Connect with `opencode auth login`, then list them:

```bash
opencode models | grep '^kiro/'
```

See the README's "Local development (path source)" section for the full details.

## Testing against a local models.dev catalog (`OPENCODE_MODELS_PATH`)

`OPENCODE_MODELS_PATH=<path>/api.json` points opencode at a local models.dev catalog build (see `packages/cli/src/server-process.ts` at the tested OpenCode `v2.6.7` commit `e78283a2217c8c7501c5b45a4687ab1781f8e8c2`). A readable catalog file takes precedence over cached, bundled or fetched data in `packages/core/src/models-dev.ts`.

Use it to check how the plugin behaves next to a catalog that already has a `kiro` entry. The plugin replaces that entry with its bundled models and keeps only its provider settings:

```bash
OPENCODE_MODELS_PATH=/abs/path/to/api.json opencode
```

## Beware of stale plugin caches

Npm-spec plugins resolve from the OpenCode 2 package cache at `${XDG_CACHE_HOME:-$HOME/.cache}/opencode/npm/<name>@<spec>/<generation>/`, not your working copy. The OpenCode v1 cache under `${XDG_CACHE_HOME:-$HOME/.cache}/opencode/packages/` is unrelated to OpenCode 2 and can be ignored. The installed package is under that generation's `node_modules/<name>`. The host checks unpinned specs (bare, tag or range) for newer versions in the background and marks them outdated; it installs an update only when you trigger one (`opencode2 plugin update`, or the update action in the TUI Plugins dialog) or after the cache is cleared. An exact version is never re-resolved, keeping installs reproducible - bump the pin, or remove the cache entry, to pick up a rebuild. Absolute directory sources load from your checkout instead. When iterating locally:

- Prefer the absolute built `dist/` directory source above and rebuild after edits, or pin an exact npm version and bump it on each change.
- If a stale build or a stale bundled `kiro-acp-ai-provider` is in use (symptom: `sdk.languageModel is not a function`), remove the cached copies and retry:

  ```bash
  rm -r "${XDG_CACHE_HOME:-$HOME/.cache}/opencode/npm/opencode-kiro@"*
  rm -r "${XDG_CACHE_HOME:-$HOME/.cache}/opencode/npm/kiro-acp-ai-provider@"*
  ```

  After clearing the cache, restart the background server using the installed OpenCode 2 executable (`opencode2 service restart`). Quitting and relaunching the TUI is sufficient only when it owns a standalone server (`--standalone` or a disabled background service). If the TUI is attached to an external server (`--server <url>`), restart that server separately.

- For package installs, the TUI half (sidebar credits box and footer chip) is discovered from the same cached package's `./tui` export, so it is subject to the same caching; there is no separate `cli.json` entry to clear.

## Verifying in a clean-room sandbox

To exercise auth, runtime model and reasoning-effort discovery, and the credits display without touching your real opencode config or first-run state, run opencode against an isolated XDG sandbox while keeping your real `HOME` (the `kiro-cli` login and its SSO token live under `~/.aws`, not under XDG, so they keep working):

```bash
SANDBOX="$(mktemp -d)"
export XDG_CONFIG_HOME="$SANDBOX/config"
export XDG_DATA_HOME="$SANDBOX/data"
export XDG_STATE_HOME="$SANDBOX/state"
export XDG_CACHE_HOME="$SANDBOX/cache"
mkdir -p "$XDG_CONFIG_HOME/opencode"

# Set this placeholder to the absolute built directory produced by `npm run build`.
export OPENCODE_KIRO_DIST="/absolute/path/to/opencode-kiro/dist"

# One plugins entry in opencode.json loads the server half; the TUI half
# (sidebar credits box, footer chip) is discovered beside the server entrypoint.
# No cli.json entry is needed.
printf '{"plugins":["%s"]}\n' "$OPENCODE_KIRO_DIST" > "$XDG_CONFIG_HOME/opencode/opencode.json"
```

Then run the tested host against the sandbox. Because `HOME` is untouched, `kiro-cli` auth still works; because XDG is sandboxed, opencode starts from a fresh, empty config, so you can verify first-run behavior (no stored credential, auth-gated runtime model discovery). If validating a packed artifact instead, a `name@file:` tarball install only covers the server half: the TUI half does not load and OpenCode shows a `Plugin failed` notice (see the README). To check the TUI, use the absolute `dist/` directory or a registry install.

Notes for macOS:

- There is no `timeout`. Wrap long-running probes with `perl -e 'alarm 30; exec @ARGV' -- <command>`.
- Copying the opencode binary invalidates its Bun single-file signature. Re-sign it with `codesign --force --sign - /path/to/opencode` before running.

## Pull requests

- Link an issue. Use `Fixes #123` or `Closes #123` in the description.
- Keep PRs small and focused. One logical change per PR.
- Include tests for new behavior and make sure `npm test` passes.
- Explain what changed and how you verified it (tests run, manual steps).
- Update the README if you change user-facing behavior.

## Commit and PR title style

Use conventional commit style for commit messages and PR titles. A clear title is usually enough, a long body is not required:

```
type: short summary
```

Common types: `feat`, `fix`, `docs`, `chore`, `refactor`, `test`.

Examples:

- `fix: handle auth path on Windows`
- `feat: show credits unit in the sidebar box`
- `docs: clarify local development setup`

## Style

- Plain hyphens only. No em-dashes or en-dashes anywhere in code or docs.
- Match the existing code and README tone: terse and practical.

## Releasing

Maintainer notes for the `0.6.x` stable OpenCode 2 line on `main`.

- **Stable OpenCode 2 releases use `latest`.** Merge to `main` before publishing `0.6.1`. OpenCode v1 users stay on the exact `opencode-kiro@0.4.0` pin; `latest` now follows the OpenCode 2 line:

  ```bash
  npm publish
  ```

- **Exact development pins, optional peers for OpenTUI and Solid.** Keep the `@opencode/plugin` development pin exactly `2.0.20` for types and tests only. Do not declare a peer dependency for it: the host supplies the plugin API at runtime. The host also supplies `@opentui/solid` and `solid-js`: keep them out of `dependencies`, as exact development pins plus optional peers with the range `*`. Any version is accepted because OpenCode uses its own copies, so a narrower range would only make installs fail. Keep `kiro-acp-ai-provider` in `dependencies`, pinned to an exact version string. Never use dist-tags or `^`/`~`/`*` for these pins. When re-pinning, verify the installed `@opencode/plugin` tarball matches the tested OpenCode contract (exports map, TUI slot types, event union) and keep `docs/COMPATIBILITY.md`, the current `CHANGELOG.md` section, and the README in step; `test/scaffold.test.ts` fails on any drift between them and `package.json`.
- **Before publishing.** Run `npm run typecheck` and `npm test` (the suite includes a real `npm pack` and a hermetic install), then run the built `dist/` directory, or the package from a local registry, against the tested OpenCode commit end to end (auth, model discovery, effort on the wire, credits surfaces). A `name@file:` tarball entry does not load the TUI half. Fill the version's `CHANGELOG.md` section and update `docs/COMPATIBILITY.md` before the pack, since README and docs are part of the release tree.
- **After publishing.** Confirm `npm view opencode-kiro dist-tags` shows `latest` on the new version, and that the registry `dist.shasum` matches the pre-flight `npm pack` shasum.
- **Compatibility and known limitations.** `0.5.0` is the first stable OpenCode 2 release, tested on OpenCode 2.0.26; `0.5.1` and `0.5.2` are tested on 2.0.29; `0.6.0` and `0.6.1` are tested on 2.6.7. Keep the known limitations documented, including the live text-credits workaround. Do not claim compatibility with untested later hosts or OpenCode v1; check upgrades from `0.4.0` when changing migration guidance.
