// OpenCode. Measured against opencode 1.19.6 and 2.6.7 (see "OpenCode contract" in the
// root README).
//
// OpenCode has no plugin manifest of its own and no install from a repo
// folder: it loads any .js file in ~/.config/opencode/plugins/. The Ideafy app
// downloads this plugin and puts a one-line loader there that re-exports
// plugins/ideafy/opencode/index.js; that module registers the MCP server
// through OpenCode's config hook, from the launch line in the manifest below.
// No npm package, no new distribution channel.

import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { json, rawUrl } from "./index.mjs";

const PLUGIN_DIR = "plugins/ideafy";
const MANIFEST = `${PLUGIN_DIR}/.opencode-plugin/plugin.json`;
const MODULE = `${PLUGIN_DIR}/opencode/index.js`;

/** The loader the app writes into OpenCode's plugins folder (IDE-914 owns the real one). */
export const loaderSource = (moduleFile) => `export { default } from ${JSON.stringify(pathToFileURL(moduleFile).href)};\n`;

export default {
  id: "opencode",
  label: "OpenCode",
  pluginDir: PLUGIN_DIR,

  files: (meta) => [
    {
      // Name, version and the one MCP launch line. opencode/index.js reads the
      // line from here and verify-bundle starts the server with it, so it
      // lives in one place.
      path: MANIFEST,
      content: json({
        name: meta.name,
        version: meta.version,
        description: meta.summary,
        mcpServers: { [meta.name]: { command: "sh", args: ["./mcp/launch.sh"] } },
      }),
    },
  ],

  mcp: {
    file: MANIFEST,
    /** How the module starts the server: relative args resolved against the installed folder. */
    launch: (server, pluginRoot) => ({
      command: server.command,
      args: server.args.map((arg) => (arg.startsWith("./") ? join(pluginRoot, arg) : arg)),
      cwd: undefined,
    }),
  },

  hooks: { file: MODULE, generated: false },

  published: (meta) => [{ url: rawUrl(meta, MANIFEST), expect: `"version": "${meta.version}"` }],

  update: {
    command: null,
    hint: "Ideafy updates it from the Updates screen",
  },

  /**
   * A loader in a throwaway XDG_CONFIG_HOME's opencode/plugins/ folder, then
   * `opencode mcp list`: does this OpenCode still load the module, and does
   * its config hook register exactly one ideafy server?
   * Returns { skipped } | { ok, detail }.
   */
  installCheck({ repoRoot, work, meta }) {
    if (spawnSync("opencode", ["--version"], { encoding: "utf8" }).status !== 0) {
      return { skipped: "opencode is not on PATH" };
    }
    const home = join(work, "opencode-home");
    const plugins = join(home, "config", "opencode", "plugins");
    mkdirSync(plugins, { recursive: true });
    writeFileSync(join(plugins, `${meta.name}.js`), loaderSource(join(repoRoot, MODULE)));
    const env = {
      ...process.env,
      XDG_CONFIG_HOME: join(home, "config"),
      XDG_DATA_HOME: join(home, "data"),
      XDG_CACHE_HOME: join(home, "cache"),
      XDG_STATE_HOME: join(home, "state"),
      OPENCODE_DISABLE_AUTOUPDATE: "1",
    };
    const listed = spawnSync("opencode", ["mcp", "list"], { cwd: work, env, encoding: "utf8", timeout: 60000 });
    // eslint-disable-next-line no-control-regex
    const out = `${listed.stdout}\n${listed.stderr}`.replace(/\x1b\[[0-9;]*m/g, "");
    const rows = out.split("\n").filter((line) => new RegExp(`\\b${meta.name}\\b`).test(line) && line.includes("launch.sh"));
    if (rows.length !== 1) {
      return { ok: false, detail: `opencode mcp list: expected one ${meta.name} row running mcp/launch.sh, got ${rows.length}: ${out.trim().slice(0, 400)}` };
    }
    return { ok: true, detail: `loads the module, lists one ${meta.name} server` };
  },
};
