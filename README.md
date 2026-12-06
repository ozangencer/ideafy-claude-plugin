# Ideafy Claude Code Marketplace

Claude Code plugin marketplace for [Ideafy](https://ideafy.dev) — kanban integration with MCP tools, phase-aware hooks, and workflow skills.

## Install

### Option 1 — via Ideafy app (recommended)

Install Ideafy, open **Settings → Claude Code integration**, enable the toggle. The app copies the plugin into `~/.claude/plugins/cache/ideafy@ideafy/` and registers it automatically.

### Option 2 — via Claude Code marketplace

```
/plugin marketplace add ozangencer/ideafy-claude-plugin
/plugin install ideafy@ideafy
```

Restart Claude Code after install.

## What's included

| Plugin | Description |
|---|---|
| [ideafy](./plugins/ideafy) | MCP tools (card CRUD, pool, session binding), UserPromptSubmit + PreToolUse hooks, `ideafy-workflow` skill |

## Dependencies on the host

- Ideafy app running on `localhost:${IDEAFY_PORT:-3030}` (hooks forward prompt context here)
- Ideafy SQLite DB at the OS-standard Electron userData dir (auto-resolved — macOS / Linux / Windows)
- Nothing to install when the Ideafy app is on the machine: the MCP server runs under the app's own Electron (`mcp/launch.sh` reads the path the app writes to `<userData>/electron-exec`). Without the app, Node.js 22.5 or newer as `node` on PATH

If the server is unreachable, the hooks emit a single reminder asking the user to launch Ideafy, then stay silent. A Work project gets no reminder.

## Versioning

The plugin's version is written once, in `plugin.meta.json`. Every manifest is
generated from it and from `targets/`; none is edited by hand.

```
node scripts/build-manifests.mjs --version X.Y.Z   # bump, rewrite every target's manifests
node scripts/build-manifests.mjs --check           # exit 1 when a file on disk differs
node scripts/build-manifests.mjs --targets         # the target list as JSON
node scripts/verify-bundle.mjs                     # --check, then start the server per target
```

## Targets

One plugin folder, `plugins/ideafy/`, serves every CLI. The MCP bundle
(`mcp/index.js`, `mcp/launch.sh`), the skills and the hook scripts exist once;
a target only adds its own manifests next to them.

| Target | Marketplace | Manifest | MCP config | Hook file |
|---|---|---|---|---|
| Claude Code | `.claude-plugin/marketplace.json` | `plugins/ideafy/.claude-plugin/plugin.json` | `plugins/ideafy/.mcp.json` | `plugins/ideafy/hooks/hooks.json` (by hand) |
| Codex | `.agents/plugins/marketplace.json` | `plugins/ideafy/.codex-plugin/plugin.json` | `plugins/ideafy/.codex-mcp.json` | `plugins/ideafy/hooks/codex-hooks.json` (generated, empty for now) |

A new CLI is a file in `targets/` and a line in `targets/index.mjs`. A target
exports: `files(meta)` (the manifests it writes), `mcp` (its config file and how
that CLI starts the server from an installed copy), `hooks` (where its hook file
lives), `published(meta)` (raw URLs that prove a release landed), `update` (what
the user runs), and optionally `installCheck` (a real install into a throwaway
home). If a CLI cannot share the folder, its target points `pluginDir` at a
generated sibling instead; nothing else changes.

## Codex contract

Measured on codex-cli 0.174.0 with a hand-made plugin in a throwaway
`CODEX_HOME` (2026-12-06). Re-measure when Codex moves; `verify-bundle`'s real
install catches a manifest Codex no longer accepts.

**Install path**

- `codex plugin marketplace add <path or repo>` then `codex plugin add ideafy@ideafy`.
- The plugin folder is copied whole to `$CODEX_HOME/plugins/cache/ideafy/ideafy/<version>/`
  (Claude's files come along; harmless).
- `config.toml` gets `[marketplaces.ideafy]` (`source_type`, `source`) and
  `[plugins."ideafy@ideafy"] enabled = true`. No `mcp_servers` entry is written:
  the server comes from the plugin, and `codex mcp list` shows it with the cache
  folder as Cwd.
- The cache folder is named after the manifest's `version`. Running `plugin add`
  again after a bump installs the new folder and removes the old one.
- `codex plugin marketplace upgrade` only acts on Git marketplaces ("No
  configured Git marketplaces to upgrade" for a local one). Not measured: the
  upgrade of a Git marketplace, since nothing is published yet.

**What Codex reads without being told**

- With no `hooks` field in the manifest, Codex loads `hooks/hooks.json` by
  itself, and it sets `CLAUDE_PLUGIN_ROOT` for hook commands, so Claude's four
  hooks would run in Codex unadapted. Naming a file in `hooks` replaces that
  default: with the generated empty `hooks/codex-hooks.json`, no hook ran.
- With `mcpServers` naming `.codex-mcp.json`, one `ideafy` server is listed, the
  named one. Claude's `.mcp.json` is not added next to it.
- So the manifest always names all three: `skills`, `mcpServers`, `hooks`.

**MCP server**

- Started with the installed plugin folder as cwd when the config says
  `"cwd": "."`; `./mcp/launch.sh` resolves from there. No plugin-root variable
  is needed in the MCP config.
- The server gets a short environment: `PATH`, `HOME`, `USER`, `LOGNAME`,
  `SHELL`, `TMPDIR`, `LANG`, `TERM`, `PWD`, plus what `env_vars` names.
  `IDEAFY_USER_DATA` arrived because it is listed. A variable the launcher
  starts to read must be added to `env_vars` in `targets/codex.mjs`.
- In `codex exec` the server started with no approval prompt.

**Hooks** (for the card that adapts them)

- Trust: without persisted trust a plugin hook does not run in `codex exec`, and
  nothing is printed about it. `--dangerously-bypass-hook-trust` runs it for one
  invocation. The interactive trust prompt, and whether it returns on every
  release, could not be measured from a non-interactive run; the earlier finding
  stands that trust is stored per command, so a hook's command line must never
  change between releases — logic goes in the script.
- Command environment: cwd is the session's cwd. `PLUGIN_ROOT` and
  `CLAUDE_PLUGIN_ROOT` both point at the cache folder; `PLUGIN_DATA` and
  `CLAUDE_PLUGIN_DATA` at `$CODEX_HOME/plugins/data/ideafy-ideafy`.
- stdin, `UserPromptSubmit`: `session_id`, `turn_id`, `transcript_path`, `cwd`,
  `hook_event_name`, `model`, `permission_mode`, `prompt`.
- stdin, `PreToolUse`: the same head, then `tool_name`, `tool_input`,
  `tool_use_id`. A file edit is `tool_name: "apply_patch"` with the whole patch
  as text in `tool_input.command` (`*** Add File: <path>` / `*** Update File:`),
  so the path is parsed out of the patch. A shell command is `tool_name: "Bash"`
  with `tool_input.command`. Matchers `*` and `Write|Edit`-style alternations
  are accepted.
- Refusing: exit 2 with the reason on stderr. Codex reports "Command blocked by
  PreToolUse hook: <reason>" to the model and the edit does not happen.
- Context: `UserPromptSubmit` stdout reached the session transcript both as
  plain text and as `{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"…"}}`.
  The model did not act on a planted instruction in either run; how firmly it
  follows hook context is not settled here.

**Not done here**

- The skill text still says "Edit/Write" where Codex says `apply_patch`.
- A machine that has both this plugin and the `ideafy` entry the app writes into
  `config.toml` would list the tools twice.

## Releasing

Only `plugins/ideafy/` reaches users; keep maintainer notes in this file, not in the plugin folder. `plugin.meta.json`, `targets/` and `scripts/` stay outside it for the same reason.

1. From a clean checkout of the Ideafy app at the commit to ship: `cd mcp-server && npm run build`.
2. Copy its `dist/index.js` to `plugins/ideafy/mcp/index.js`.
3. `node scripts/build-manifests.mjs --version X.Y.Z`: writes the version into `plugin.meta.json` and every target's manifests.
4. `node scripts/verify-bundle.mjs < /dev/null`: checks the manifests against the build, then per target installs the plugin the way that CLI does and starts the server on every launcher path.
5. Commit and push `main`. No tag: the marketplaces read the version field.
6. Check each target's `published` URLs and tell users its `update` command (`node scripts/build-manifests.mjs --targets`).

## Layout

```
plugin.meta.json                  name, version, author: the one place the version is written
targets/                          one file per CLI, listed in index.mjs
scripts/                          build-manifests.mjs, verify-bundle.mjs
.claude-plugin/marketplace.json   Claude Code marketplace index (generated)
.agents/plugins/marketplace.json  Codex marketplace index (generated)
plugins/
  └─ ideafy/                      the plugin, shared by every target
```
