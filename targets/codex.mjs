// Codex CLI. Measured against codex-cli 0.174 (see "Codex contract" in the
// root README) — the manifest names every file it uses, because Codex reads
// `.mcp.json` and `hooks/hooks.json` on its own when the manifest is silent,
// and those two are Claude's.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { json, rawUrl } from "./index.mjs";

const PLUGIN_DIR = "plugins/ideafy";
const MARKETPLACE = ".agents/plugins/marketplace.json";
const MANIFEST = `${PLUGIN_DIR}/.codex-plugin/plugin.json`;
const MCP_NAME = ".codex-mcp.json";
const HOOKS_NAME = "hooks/codex-hooks.json";
const MCP = `${PLUGIN_DIR}/${MCP_NAME}`;
const HOOKS = `${PLUGIN_DIR}/${HOOKS_NAME}`;

// The events the Ideafy app listens to from a Codex session (its own
// ~/.codex/hooks.json entry names the same seven).
export const HOOK_EVENTS = [
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PermissionRequest",
  "Stop",
  "Interrupt",
  "SessionEnd",
];
/** Never edit: see the hooks file below. */
export const HOOK_COMMAND = 'sh "$PLUGIN_ROOT/hooks/codex.sh"';
// Seconds. Codex clamps these two to 3 and prints a warning on every run when
// the file asks for more. Like the command, a timeout is part of what the user
// trusted: leave them alone.
const HOOK_TIMEOUT_S = 5;
const SHORT_TIMEOUT_S = { SessionEnd: 3, Interrupt: 3 };

const codex = (home, args) =>
  spawnSync("codex", args, { env: { ...process.env, CODEX_HOME: home }, encoding: "utf8" });

export default {
  id: "codex",
  label: "Codex",
  pluginDir: PLUGIN_DIR,

  files: (meta) => [
    {
      path: MARKETPLACE,
      content: json({
        name: meta.name,
        interface: { displayName: "Ideafy" },
        plugins: [
          {
            name: meta.name,
            source: { source: "local", path: `./${PLUGIN_DIR}` },
            policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
            category: "Productivity",
          },
        ],
      }),
    },
    {
      path: MANIFEST,
      content: json({
        name: meta.name,
        version: meta.version,
        description: meta.summary,
        author: meta.author,
        keywords: meta.keywords,
        skills: "./skills/",
        mcpServers: `./${MCP_NAME}`,
        hooks: `./${HOOKS_NAME}`,
        interface: {
          displayName: "Ideafy",
          shortDescription: "Track your work on the Ideafy board from Codex",
          developerName: meta.author.name,
          category: "Productivity",
          capabilities: ["Interactive", "Read", "Write"],
          websiteURL: "https://ideafy.dev",
        },
      }),
    },
    {
      path: MCP,
      content: json({
        mcpServers: {
          [meta.name]: {
            command: "sh",
            // Relative on purpose: Codex starts the server with the installed
            // plugin folder as cwd, and expands no plugin-root variable here.
            args: ["./mcp/launch.sh"],
            cwd: ".",
            // Codex hands an MCP server a short fixed environment; anything
            // else the launcher reads has to be named.
            env_vars: ["HOME", "PATH", "IDEAFY_USER_DATA", "IDEAFY_PORT"],
          },
        },
      }),
    },
    {
      // One fixed line for every event; hooks/codex.sh reads the event from
      // stdin and decides. The line must never change between releases: Codex
      // stores hook trust per command, and a new byte here asks every user to
      // approve the hook again. Logic goes in the script. Naming this file in
      // the manifest is also what keeps Codex from running Claude's
      // hooks/hooks.json.
      path: HOOKS,
      content: json({
        hooks: Object.fromEntries(
          HOOK_EVENTS.map((event) => [
            event,
            [{ hooks: [{ type: "command", command: HOOK_COMMAND, timeout: SHORT_TIMEOUT_S[event] ?? HOOK_TIMEOUT_S }] }],
          ]),
        ),
      }),
    },
  ],

  mcp: {
    file: MCP,
    /** How Codex starts the server from an installed copy. */
    launch: (server, pluginRoot) => ({
      command: server.command,
      args: server.args,
      cwd: join(pluginRoot, server.cwd ?? "."),
    }),
  },

  hooks: { file: HOOKS, generated: true },

  published: (meta) => [
    { url: rawUrl(meta, MARKETPLACE), expect: `"path": "./${PLUGIN_DIR}"` },
    { url: rawUrl(meta, MANIFEST), expect: `"version": "${meta.version}"` },
  ],

  update: {
    command: "codex plugin marketplace upgrade && codex plugin add ideafy@ideafy",
    hint: "then `codex mcp list` shows ideafy from the plugin cache",
  },

  /**
   * A real install into a throwaway CODEX_HOME: does this Codex still accept
   * the manifest, and does it list the server the manifest names?
   * Returns { skipped } | { ok, detail }.
   */
  installCheck({ repoRoot, work, meta }) {
    if (spawnSync("codex", ["--version"], { encoding: "utf8" }).status !== 0) {
      return { skipped: "codex is not on PATH" };
    }
    const home = join(work, "codex-home");
    mkdirSync(home, { recursive: true });

    const added = codex(home, ["plugin", "marketplace", "add", repoRoot]);
    if (added.status !== 0) return { ok: false, detail: `marketplace add: ${(added.stderr || added.stdout).trim()}` };
    const installed = codex(home, ["plugin", "add", `${meta.name}@${meta.name}`]);
    if (installed.status !== 0) return { ok: false, detail: `plugin add: ${(installed.stderr || installed.stdout).trim()}` };

    const cache = join(home, "plugins", "cache", meta.name, meta.name, meta.version);
    if (!existsSync(join(cache, "mcp", "index.js"))) {
      return { ok: false, detail: `expected the plugin at plugins/cache/${meta.name}/${meta.name}/${meta.version}` };
    }
    const listed = codex(home, ["mcp", "list"]);
    const rows = listed.stdout.split("\n").filter((line) => line.startsWith(`${meta.name} `));
    if (rows.length !== 1 || !rows[0].includes("./mcp/launch.sh")) {
      return { ok: false, detail: `codex mcp list: expected one ${meta.name} row running ./mcp/launch.sh, got ${rows.length}: ${rows.join(" | ")}` };
    }
    return { ok: true, detail: `installs ${meta.version}, lists one ${meta.name} server` };
  },
};
