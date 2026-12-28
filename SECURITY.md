# Security Policy

## Supported versions

Only the latest published version of each active line on npm receives security fixes: `0.6.x` is the stable OpenCode 2 line on npm `latest`, and OpenCode v1 users stay on `0.4.0`. Check the npm dist-tags and the release notes in this repo for the current versions, and please upgrade before reporting.

## Scope and threat model

This plugin does not store or transmit AWS credentials itself. With **Kiro CLI Login**, authentication is delegated to the official `kiro-cli`, which owns the login and its tokens and keeps them in its own store. The plugin's auth authority is then `verifyAuthAsync()`, which delegates to `kiro-cli`; the only credential the plugin stores is a non-secret presence record (`expires: 0`, no token copies). A Kiro API key is a secret, see [API keys](#api-keys). The plugin never reads opencode's private `auth.json` and never writes `tui.json`. It forwards prompts to a locally spawned `kiro-cli` process over the Agent Client Protocol (ACP) and sends no credentials, prompt content, or telemetry anywhere beyond that local process and the Kiro service that `kiro-cli` connects to.

Like opencode itself, the agent is not sandboxed; the plugin runs within opencode's trust and permission model.

Out of scope:

| Area | Where to report |
| ---- | --------------- |
| Bugs in `kiro-cli` or the Kiro service | Amazon Web Services |
| How the Kiro service handles your data | Governed by AWS policy |
| opencode core, its permission model, or plugin loader | The opencode project |
| Your own opencode config or `plugin` list (user-controlled) | Not a vulnerability |

### API keys

A pasted key is stored by opencode in its credential store, and opencode shows it where it shows stored credentials, such as `opencode auth export`. `KIRO_API_KEY` stays in the environment of the opencode server. The plugin gives the key to `kiro-cli` only in the environment of the process it starts, not on a command line or in a file, and the SDK's MCP bridge does not get it. What `kiro-cli` keeps in its private directory (macOS and Linux) is up to Kiro.

These can get the key:

- Processes of the same OS user can read the environment of the opencode server and of `kiro-cli`, for example with `ps eww`. That includes commands the model runs in the shell tool.
- Children that opencode starts itself inherit the server's `KIRO_API_KEY`: formatters, command templates with `` !`...` ``, worktree start commands, git and terminals.
- Kiro's own child processes can inherit it from `kiro-cli`.
- A project's opencode config can point the Kiro provider to another package and server, or put `{env:KIRO_API_KEY}` into the settings of any MCP server, also a remote one. Only open projects you trust.

The plugin hides `KIRO_API_KEY` from shell commands (also `!`) and from local MCP servers, except where you set it for a server yourself. This is not isolation:

- It depends on opencode's plugin interfaces. Without them nothing is hidden, and a failed registration is only logged.
- While the plugin is not installed yet, opencode starts local MCP servers first, so they get the key until the plugin is loaded. In CI, run `opencode plugin add` in a step without the secret.
- Shell startup files that set the variable, such as `~/.zshenv` or `config.fish`, bring it back.

## Reporting a vulnerability

Please report security issues privately through GitHub. Open the repo's **Security** tab and choose **Report a vulnerability** to file a private advisory.

Do not open a public issue for security problems.

Include what you found, affected version, and steps to reproduce if you have them.

## AI-generated reports

Low-effort or obviously AI-generated security reports may be closed without a response. Please only open a report you have understood and verified yourself.

## What to expect

This is a single-maintainer project, so responses are best effort. Expect an initial acknowledgement within about 7 days. Fixes for confirmed issues are shipped as a new npm release and disclosed once a patch is available.
