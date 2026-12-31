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
| Antigravity | none (installed from the folder or the repo URL) | `plugins/ideafy/.antigravity-plugin/plugin.json` | `plugins/ideafy/mcp_config.json` | `plugins/ideafy/hooks.json` (generated) |
| OpenCode | none (the Ideafy app puts a loader in `~/.config/opencode/plugins/`) | `plugins/ideafy/.opencode-plugin/plugin.json` | the manifest's `mcpServers`, registered by the module's `config` hook | `plugins/ideafy/opencode/index.js` (by hand) |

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

**Hooks**

- Trust, interactive (measured 2026-12-06 over a pty): the first interactive
  `codex` after the install opens "Hooks need review · 7 hooks are new or
  changed" with three choices: Review hooks, Trust all and continue, Continue
  without trusting (hooks won't run). Trusting writes one
  `[hooks.state."ideafy@ideafy:hooks/codex-hooks.json:<event>:0:0"]` table per
  event to `config.toml`, each with a `trusted_hash` and a
  `trusted_content_hash`. The key names the plugin, the hooks file, the event
  and the entry's position: no version, no cache path.
- Trust across releases (0.179.0, measured 2026-12-22): **every release ends
  it.** The approval covers the contents of the whole plugin folder, so after
  any changed file `hooks/list` says `modified` and the hooks are skipped,
  while `config.toml` still has the old `trusted_hash`. (On 0.174 it survived
  as long as `hooks/codex-hooks.json` kept its entries.)
- Trust without a terminal: `codex app-server`, `hooks/list` for each hook's
  `key`, `currentHash` and `trustStatus`, then `config/batchWrite` with one
  upsert on `hooks.state` = `{ <key>: { trusted_hash: <currentHash> } }`; Codex
  adds `trusted_content_hash` itself. It is what "Trust all and continue"
  calls. The Ideafy app does this on the person's click, for this plugin's
  hooks only, and repeats it after an update started in the app.
- Without persisted trust a plugin hook does not run in `codex exec`, and
  nothing is printed about it: policy and edit check are off and the user sees
  no sign of it. `--dangerously-bypass-hook-trust` runs it for one invocation.
- The command line `sh "$PLUGIN_ROOT/hooks/codex.sh"` is the same for all seven
  events and must never change; logic goes in the script.
  `scripts/verify-hooks.mjs` fails when an event runs anything else.
- Timeouts: Codex clamps `SessionEnd` and `Interrupt` hooks to 3s and, when
  the file asks for more, says so in a warning on every run ("clamping
  SessionEnd hook timeout to 3s"). The file asks for 3 on those two and 5 on
  the rest.
- Command environment: cwd is the session's cwd, and the whole environment of
  the `codex` process comes through (`IDEAFY_PORT`, `IDEAFY_CARD_ID`,
  `IDEAFY_APP_RUN` all arrived). `PLUGIN_ROOT` and `CLAUDE_PLUGIN_ROOT` both
  point at the cache folder; `PLUGIN_DATA` and `CLAUDE_PLUGIN_DATA` at
  `$CODEX_HOME/plugins/data/ideafy-ideafy`.
- stdin, `UserPromptSubmit`: `session_id`, `turn_id`, `transcript_path`, `cwd`,
  `hook_event_name`, `model`, `permission_mode`, `prompt`.
- stdin, `PreToolUse`: the same head, then `tool_name`, `tool_input`,
  `tool_use_id`. A file edit is `tool_name: "apply_patch"` with the whole patch
  as text in `tool_input.command` (`*** Add File: <path>` / `*** Update File:`
  / `*** Delete File:` / `*** Move to:`), so the paths are parsed out of the
  patch, by the app (`lib/codex-patch-files.ts`). A shell command is
  `tool_name: "Bash"` with `tool_input.command`.
- Refusing: exit 2 with the reason on stderr. Codex prints `hook: PreToolUse
  Blocked`, reports "Command blocked by PreToolUse hook: <reason>" to the model
  and the edit does not happen. Measured end to end: an `apply_patch` on a file
  with someone else's uncommitted change was refused with the app's sentence,
  and the model quoted it instead of working around it.
- Context: the hook prints
  `{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"…"}}`
  and the model follows it. Measured end to end with the real policy: in a
  registered project, a first prompt asking for a code change was answered with
  only "Create this as a Backlog card?", as the creation offer tells it to. The
  plain-text form was not compared again; the JSON form is the one in use.
- Policy size, as Codex gets it on every turn of a bound session (characters,
  before the card's own extra lines): no card yet 2833 (once), ideation 2476,
  backlog 2342, bugs 2422, in progress 2766, test 2130. A real in-progress chain
  card with its extra lines came to 3228. Roughly 600 to 800 tokens a turn.
- An app run is skipped: with `IDEAFY_APP_RUN=1` the script asks for no policy
  and reports nothing, and an `apply_patch` gets the branch check only. A test
  started from inside an Ideafy run inherits that variable; unset it
  (`env -u IDEAFY_APP_RUN`) or the hook looks dead.

**What the hook does** (`plugins/ideafy/hooks/codex.sh`)

| Event | Asks the app | Prints |
| --- | --- | --- |
| `UserPromptSubmit` | `/api/hook-context?provider=codex`, then `/api/session-activity` in the background | the policy JSON, or nothing |
| `PreToolUse` | `/api/session-activity` in the background; for `apply_patch` also `/api/pre-edit-check?provider=codex&folderCheck=1` and waits | a refusal on stderr, exit 2 |
| `SessionEnd` | `/api/session-activity`, `/api/session-end` | nothing |
| the other four | `/api/session-activity` in the background | nothing |

App closed: nothing is printed and the edit goes through. The one exception is
a short "launch Ideafy" note on a prompt, only in a registered project that is
not a Work project.

**Not done here**

- The skill text still says "Edit/Write" where Codex says `apply_patch`.
- The policy `bind_session_to_card` returns still carries Claude's tool names;
  the next turn's hook gives the Codex wording.
- A machine that also has the entry the app writes into `~/.codex/hooks.json`
  reports every event to `session-activity` twice. Policy and edit check come
  from the plugin only, so they do not double.
- A file written by a shell command (`sed -i`, `cat >`) does not pass through
  `apply_patch` and is not checked, as with Bash in Claude Code.
- A machine that has both this plugin and the `ideafy` entry the app writes into
  `config.toml` would list the tools twice.

## Antigravity contract

What `agy` (Antigravity CLI) does with this plugin, measured on agy 1.4.8 with
a hook that wrote its stdin to a file, then with the generated `hooks.json`
and `hooks/antigravity.sh` against a fake Ideafy server. Where the docs at
antigravity.google/docs/hooks disagree, the measurement wins.

- **Layout.** agy reads `.antigravity-plugin/plugin.json`, `mcp_config.json`,
  `hooks.json` and `skills/` at the plugin root; Claude's `.mcp.json` and
  `hooks/hooks.json` are reported as "never loaded" warnings and ignored, so
  the three CLIs share `plugins/ideafy/`. `agy plugin validate --json` passes
  with those two warnings only. Its YAML parser rejected
  `argument-hint: [a] [b]` unquoted, which dropped `product-narrative`; the
  value is quoted now.
- **Install.** `agy plugin install <local plugin folder>` stages a copy in
  `~/.gemini/config/plugins/ideafy/` and installs 2 skills, 1 MCP server
  (`ideafy`, namespaced `ideafy_ideafy` at runtime) and 1 hook group, enabled,
  with no approval asked. `agy plugin list --json` prints
  `[{ name, enabled, version, source, path, skills, mcpServers, hooks }]`.
  Install from the GitHub URL of this multi-plugin repo: not measured.
- **Payload.** camelCase JSON with `conversationId`, `workspacePaths`,
  `lastUserInput`, `modelName`, `transcriptPath`, `artifactDirectoryPath`.
  **No `hookEventName` and no `cwd`**, although the docs list both: every
  event's command passes its name as the script's argument, and the session's
  folder is the first workspace path. PreToolUse carries
  `toolCall: { args, name }` (`write_file` / `edit_file` with `args.Path`);
  Stop carries `terminationReason`, `fullyIdle`, `executionNum`.
- **Turns.** PreInvocation fires before every model call. `invocationNum`
  restarts at 0 on every user turn (checked over a resumed second turn), so
  the server answers only call 0 and 204 after. A `systemMessage` injected on
  call 0 stays in front of the turn's later calls (the reply after a tool
  call still followed it).
- **Refusal.** `{"decision":"deny","reason":…}` from PreToolUse blocks the
  call; the model sees the reason and reports it. Other tools get
  `{"decision":"allow"}`, which hands them on to agy's own policy.
- **Hook cwd and PLUGIN_ROOT.** A hook runs with its `hooks.json` folder as
  cwd; `PLUGIN_ROOT` was not set for a workspace hook. The command tries
  `$PLUGIN_ROOT`, then the cwd, then `~/.gemini/config/plugins/ideafy`.
  Whether an installed plugin's hook gets `PLUGIN_ROOT`: not measured (a
  throwaway HOME has no agy sign-in, so no turn could run there).
- **Not seen.** PostToolUse did not fire in `-p` runs, neither after a
  successful nor after a refused `write_file`. agy has no permission event and
  no session end: Stop closes every turn, and a closed agy is noticed by its
  pid and the app's writer TTL.
- **Cancel.** `terminationReason: "USER_CANCELED"` on Esc: from the docs, not
  measured.

## OpenCode contract

What OpenCode does with this plugin, measured on opencode 1.19.6 with a probe
plugin that logged every hook and event (`opencode run --auto`), then with
`plugins/ideafy/opencode/index.js` loaded from a throwaway
`XDG_CONFIG_HOME` against a fake Ideafy server. OpenCode 2 (`setup()`) has its
own section below, measured on 2.6.7 the same way.

- **Install.** OpenCode loads every `.js` in `~/.config/opencode/plugins/`
  with no config key. `opencode plugin <module>` takes an npm name only; the
  `opencode plugin add github:…::path:…` belongs to V2. So the Ideafy
  app downloads this repo's plugin folder and writes a one-line loader there:
  `export { default } from "file:///…/plugins/ideafy/opencode/index.js";`.
  No npm package. Writing that file is the app's job (IDE-914).
- **Module shape.** A path plugin must default-export an object with `id`
  and `server()`; OpenCode checks `server`/`tui` and ignores other keys, so
  `setup()` (V2) sits on the same object. Without a default object the loader
  falls back to calling every exported function, which is why the module
  exports nothing else at runtime. Plugin input:
  `client, project, worktree, directory, experimental_workspace, serverUrl, $`.
- **MCP.** The `config` hook sets `cfg.mcp.ideafy = { type: "local",
  command: ["sh", "<plugin>/mcp/launch.sh"], enabled: true }` from the
  manifest's launch line. It shows up in `opencode mcp list` (the target's
  `installCheck` relies on that).
- **Skills.** The `config` hook adds the plugin's `skills/` folder to
  `cfg.skills.paths` (both skills listed by `/skill` on 1.19.6).
- **Policy.** `chat.message(input, output)` with
  `input = { sessionID, messageID, agent, model }`; the module pushes the
  policy as a `synthetic: true` text part with a `prt_` id onto
  `output.parts`. The model followed it in a live run. The experimental
  system-prompt hook is not used.
- **File tools.** Depend on the model: most use `write`
  (`{ filePath, content }`) and `edit` (`{ filePath, oldString, newString }`);
  OpenAI models only `apply_patch` (`{ patchText }`, Codex's patch format,
  several files per call). Paths arrive absolute.
- **Refusal.** `tool.execute.before({ tool, sessionID, callID }, { args })`:
  throwing stops the call, OpenCode prints `Error: <message>` and the model
  reports it (live: "The write was blocked by an Ideafy hook").
- **Events.** `session.created`, `session.updated`, `session.status`
  (`{ sessionID, status: { type: "busy" | "idle" } }`), `session.idle`,
  `session.diff`, `file.edited` (`{ file }`). `opencode run` ends with
  `session.idle`; no session-end event.
- **Signals.** A SIGTERM/SIGINT listener in a plugin keeps OpenCode from
  exiting (the process hung). The module registers none; a closed session is
  freed by the pid every report carries (`process.pid` is OpenCode itself).
- **Not measured.** The interactive TUI (only `opencode run` was tried), what
  arrives when its terminal tab closes, the permission event (`permission.*`
  and the `permission.ask` hook: a probe run without `--auto` hung before
  logging anything).

### OpenCode 2 (`setup(ctx)`, 2.6.7)

- **Loading.** The same loader file in `plugins/` is picked up; V2 calls
  `setup(ctx)` and never `server()`. One instance per folder, inside a server.
- **Which server.** Plain `opencode` and `opencode run` join one background
  service (`serve --service`) that outlives them and keeps the environment of
  whoever started it, so its `IDEAFY_*` marks and its pid are not read. With
  `--standalone`, which the Ideafy app always passes, the server
  (`serve --stdio`) is the session's own and both count.
- **Restart recovery.** Every session is in one database with a claim on its
  unfinished turn, and a starting service takes up every claimed turn, with no
  check that another process is at work on it (seen on 2.6.7: a terminal opened
  beside a `--standalone` run did the run's work a second time; a private server
  never does this). The app's runs are marked in `<userData>/opencode-runs/`,
  one file per session with the process id; the service holds such a turn in
  `session.hook("context")` while that process lives and interrupts it after.
  A prompt the user types into the session takes the mark away.
- **MCP.** `ctx.mcp.transform((editor) => editor.set(name, config))`.
  `codemode: false`, or the tools hide behind one `execute` tool; with it they
  are `ideafy_<tool>` as in V1.
- **Skills.** `ctx.skill.transform((editor) => editor.add(…))`, one entry per
  `SKILL.md`; a skill of the same name the user keeps is left alone.
- **Policy.** `session.hook("prompt")` gets `{ sessionID, messageID, prompt: {
  text, files }, delivery }`: no agent (read with `ctx.session.get`), and what
  it returns is ignored. The policy goes into `system` in
  `session.hook("context")`, which runs before each model call.
- **File tools.** `write` and `edit` with `{ path, … }`, often relative;
  `patch` with `{ patchText }`.
- **Refusal.** `tool.hook("execute.before")` gets `{ tool, input, sessionID }`;
  throwing stops the call and the model quotes the message.
- **Events.** `ctx.event.subscribe({ types, signal })` is an async iterator over
  the whole server; payload in `event.data`. Turn ends:
  `session.execution.succeeded|failed|interrupted`. Waits: `permission.asked` /
  `permission.replied`, `form.created` / `form.replied` / `form.cancelled` (names and
  fields from the API schema, not seen live). The agent of a turn:
  `session.step.started`.

### Wire contract with the app

The module carries, it decides nothing. Every request has `provider=opencode`
and a snake_case body like Claude's and Codex's: `session_id`, `cwd`,
`hook_event_name`, plus per event:

| OpenCode | Endpoint | `hook_event_name` | Body extras |
|---|---|---|---|
| `chat.message` | `/api/hook-context?provider=opencode&card_hint=<IDEAFY_CARD_ID>` | `UserPromptSubmit` | `prompt` (the user's non-synthetic text) |
| `tool.execute.before`, `write` / `edit` | `/api/pre-edit-check?provider=opencode&folderCheck=1&appRun=0\|1` | `PreToolUse` | `tool_name: "Write"` / `"Edit"`, `tool_input` with `file_path` (OpenCode's other args kept) |
| `tool.execute.before`, `apply_patch` | same | `PreToolUse` | `tool_name: "apply_patch"`, `tool_input.patch` (the whole patch; the server splits files with `codexPatchFiles`) |
| every turn and tool, `session.created`, `session.idle`, `session.status`, `file.edited` | `/api/session-activity?provider=opencode&card=<id>&pid=<OpenCode pid>` | the event above, `SessionStart`, `Stop`, `session.status`, `file.edited` | `status`, `file_path` |

Answers: a policy is read as JSON (`additionalContext`, top level or under
`hookSpecificOutput`) or plain text; a refusal as JSON
(`permissionDecisionReason` or `reason`) or plain text; 204 is nothing. Until
the server knows `provider=opencode` it takes the Claude path: the policy
arrives in `<system-reminder>` with Claude's tool names, `write`/`edit` are
checked and `apply_patch` passes unchecked.

Timing as in `hooks/codex.sh`: policy and edit check wait at most 3 s, reports
go out unawaited with 1 s, a turn's report after its policy. App closed: no
policy, edit goes ahead, plus a one-time "launch Ideafy" note only in a
registered non-Work project (same `sqlite3` lookup). `IDEAFY_APP_RUN=1`: the
branch check only.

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
                                  (Antigravity has no index: plugins/ideafy/.antigravity-plugin/plugin.json)
                                  (OpenCode has no index: the app writes a loader; see "OpenCode contract")
plugins/
  └─ ideafy/                      the plugin, shared by every target
```

## License

The plugin is source available under the [Sustainable Use License](LICENSE), like Ideafy itself. It is free for
personal use and inside your own business. Selling it, or hosting it for others for a fee, is not allowed.
`plugins/ideafy/LICENSE` is the same text, so every install carries it.
