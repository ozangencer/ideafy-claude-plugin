// Antigravity CLI (agy). Read from antigravity.google/docs (plugins, hooks,
// build-plugins) for agy 1.4.8; what was measured live and what was not is in
// "Antigravity contract" in the root README.
//
// agy looks for `.antigravity-plugin/plugin.json` first (the multi-tool
// layout), then reads `mcp_config.json`, `hooks.json` and `skills/` at the
// plugin root. Claude's `.mcp.json` and `hooks/hooks.json` are ignored there,
// so the three CLIs share one folder without reading each other's files.

import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { json, rawUrl } from "./index.mjs";

const PLUGIN_DIR = "plugins/ideafy";
const MANIFEST = `${PLUGIN_DIR}/.antigravity-plugin/plugin.json`;
const MCP = `${PLUGIN_DIR}/mcp_config.json`;
const HOOKS = `${PLUGIN_DIR}/hooks.json`;
const ROOT = "${PLUGIN_ROOT}";

// The events the Ideafy app listens to from an agy session. agy has no
// permission event and no session end; Stop closes every turn.
export const HOOK_EVENTS = ["PreInvocation", "PreToolUse", "PostToolUse", "Stop"];
/**
 * The line every event runs, with the event's name as its argument: agy 1.4.8
 * leaves hookEventName out of the payload (measured; the docs list it). The
 * docs promise PLUGIN_ROOT only to MCP servers; measured, a hook runs with its
 * hooks.json folder as cwd, so that comes next, then the staged plugin folder.
 */
export const hookCommand = (event) =>
  `d="\${PLUGIN_ROOT:-$PWD}"; [ -f "$d/hooks/antigravity.sh" ] || d="$HOME/.gemini/config/plugins/ideafy"; sh "$d/hooks/antigravity.sh" ${event}`;
// Seconds. agy's default is 30 and every hook is synchronous: the script's
// own requests stop at 3, so 5 is the most a slow app can cost a tool call.
const HOOK_TIMEOUT_S = 5;
// PreToolUse and PostToolUse take a matcher; the other two ignore it.
const TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse"]);

export default {
  id: "antigravity",
  label: "Antigravity",
  pluginDir: PLUGIN_DIR,

  files: (meta) => [
    {
      path: MANIFEST,
      content: json({
        $schema: "https://antigravity.google/schemas/v1/plugin.json",
        name: meta.name,
        displayName: "Ideafy",
        version: meta.version,
        description: meta.summary,
        author: meta.author,
        repository: `https://github.com/${meta.repository}`,
        homepage: "https://ideafy.dev",
        keywords: meta.keywords,
      }),
    },
    {
      path: MCP,
      content: json({
        mcpServers: { [meta.name]: { command: "sh", args: [`${ROOT}/mcp/launch.sh`] } },
      }),
    },
    {
      path: HOOKS,
      content: json({
        [meta.name]: Object.fromEntries(
          HOOK_EVENTS.map((event) => {
            const handler = { type: "command", command: hookCommand(event), timeout: HOOK_TIMEOUT_S };
            return [event, TOOL_EVENTS.has(event) ? [{ matcher: "*", hooks: [handler] }] : [handler]];
          }),
        ),
      }),
    },
  ],

  mcp: {
    file: MCP,
    /** How agy starts the server from an installed copy: ${PLUGIN_ROOT} expanded in args. */
    launch: (server, pluginRoot) => ({
      command: server.command,
      args: server.args.map((arg) => arg.replaceAll(ROOT, pluginRoot)),
      cwd: undefined,
    }),
  },

  hooks: { file: HOOKS, generated: true },

  published: (meta) => [{ url: rawUrl(meta, MANIFEST), expect: `"version": "${meta.version}"` }],

  update: {
    command: `agy plugin install https://github.com/${"ozangencer/ideafy-claude-plugin"}`,
    hint: "then `agy plugin list` shows ideafy at the new version",
  },

  /**
   * `agy plugin validate` on the plugin folder: does this agy still accept the
   * manifest, the MCP file and the hooks? Multi-tool warnings (Claude's and
   * Codex's files) are expected, so only errors fail.
   * Returns { skipped } | { ok, detail }.
   */
  installCheck({ repoRoot }) {
    if (spawnSync("agy", ["--version"], { encoding: "utf8" }).status !== 0) {
      return { skipped: "agy is not on PATH" };
    }
    const out = spawnSync("agy", ["plugin", "validate", "--json", join(repoRoot, PLUGIN_DIR)], { encoding: "utf8" });
    let findings = [];
    try {
      const parsed = JSON.parse(out.stdout || "[]");
      findings = Array.isArray(parsed) ? parsed : (parsed.findings ?? parsed.issues ?? []);
    } catch {
      return out.status === 0
        ? { ok: true, detail: "agy plugin validate passed" }
        : { ok: false, detail: `agy plugin validate: ${(out.stderr || out.stdout).trim().slice(0, 400)}` };
    }
    const errors = findings.filter((f) => f && f.severity === "error");
    if (out.status !== 0 || errors.length > 0) {
      return { ok: false, detail: `agy plugin validate: ${JSON.stringify(errors.length ? errors : out.stderr).slice(0, 400)}` };
    }
    return { ok: true, detail: `agy plugin validate: no errors (${findings.length} multi-tool warning(s))` };
  },
};
