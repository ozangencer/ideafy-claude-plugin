// OpenCode. Measured against opencode 1.19.6 and 2.6.7 (see "OpenCode contract" in the
// root README).
//
// OpenCode has no plugin manifest of its own and no install from a repo
// folder: it loads any .js file in ~/.config/opencode/plugins/. The Ideafy app
// downloads this plugin and puts a one-line loader there that re-exports
// plugins/ideafy/opencode/index.js; that module registers the MCP server
// through OpenCode's config hook, from the launch line in the manifest below.
// No npm package, no new distribution channel.

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { json, rawUrl } from "./index.mjs";

const PLUGIN_DIR = "plugins/ideafy";
const MANIFEST = `${PLUGIN_DIR}/.opencode-plugin/plugin.json`;
const MODULE = `${PLUGIN_DIR}/opencode/index.js`;

/** The loader the app writes into OpenCode's plugins folder (IDE-914 owns the real one). */
export const loaderSource = (moduleFile) => `export { default } from ${JSON.stringify(pathToFileURL(moduleFile).href)};\n`;

/**
 * OpenCode 2's `mcp list` answers before its plugins have loaded, so ask a
 * private server until ideafy is connected. Its own port and password: the
 * user's shared OpenCode service is never touched.
 */
async function connectedOnV2({ cwd, env, name }) {
  const password = randomUUID();
  const server = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd,
    env: { ...env, OPENCODE_PASSWORD: password },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  for (const stream of [server.stdout, server.stderr]) stream.on("data", (chunk) => (log += chunk));
  const headers = { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` };
  let last = "no answer";
  try {
    for (const until = Date.now() + 30000; Date.now() < until; await new Promise((r) => setTimeout(r, 250))) {
      const url = log.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (!url) continue;
      last = await fetch(`${url}/api/mcp`, { headers }).then((r) => r.text(), (error) => String(error));
      let rows = [];
      try {
        rows = JSON.parse(last).data.filter((row) => row.name === name);
      } catch {
        continue;
      }
      if (rows.length === 1 && rows[0].status.status === "connected") {
        return { ok: true, detail: `OpenCode 2 loads the module and connects one ${name} server` };
      }
    }
    return { ok: false, detail: `OpenCode 2 never connected one ${name} server: ${last.slice(0, 300)} ${log.trim().slice(0, 300)}` };
  } finally {
    server.kill();
  }
}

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
   * its config hook register exactly one ideafy server? OpenCode 2 is asked
   * through a private server instead.
   * Returns { skipped } | { ok, detail }.
   */
  async installCheck({ repoRoot, work, meta }) {
    const version = spawnSync("opencode", ["--version"], { encoding: "utf8" });
    if (version.status !== 0) {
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
    if (Number(version.stdout.match(/(\d+)\.\d+\.\d+/)?.[1]) >= 2) return connectedOnV2({ cwd: work, env, name: meta.name });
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
