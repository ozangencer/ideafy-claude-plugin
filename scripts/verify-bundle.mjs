#!/usr/bin/env node
// Release gate: does the published plugin's MCP server actually start once
// a CLI has installed it? Walks every target in targets/index.mjs.
//
// Ways it has failed before, all invisible until a user hit them:
//
// 1. A missing bundle file. index.js once imported sibling modules and the
//    copy list did not grow with it. `node --check` never resolves an import,
//    so it passed on a broken bundle.
//
// 2. A native dependency. better-sqlite3 never got its binary under
//    `npm ci --ignore-scripts` and the server died with "Could not locate the
//    bindings file" on every fresh install (0.1.10–0.1.18).
//
// 3. Needing Node at all. The plugin now installs with no npm and starts
//    through mcp/launch.sh: under Ideafy's own Electron when the app has
//    written <userData>/electron-exec, under `node` otherwise.
//
// So this does what the CLI does: copies the target's plugin folder into a
// temp dir, starts the server the way the target's own MCP config says (its
// command, args and cwd), and asks it for its tools over stdio. Per target,
// once per launcher branch:
//
//   node      no electron-exec file
//   stale     electron-exec names a binary that is gone, falls back to node
//   electron  electron-exec names an installed Ideafy (skipped, and said so,
//             when none is found on this machine)
//   neither   no file and no node on PATH: a clear error, exit 1
//
// First it runs build-manifests --check: a manifest edited by hand, or a
// version bumped in one place only, fails here. A target with an install check
// (Codex, Antigravity, OpenCode) also gets a real install into a throwaway home
// when its CLI is on PATH, and says so when it skips. Then
// scripts/verify-hooks.mjs: each CLI's hook, run against a fake server.
//
// Run from the repo root: node scripts/verify-bundle.mjs
//
// Lives outside plugins/ideafy/ on purpose: this is maintainer tooling, and
// everything under plugins/ideafy/ is copied into every user's plugin cache.

import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { targets } from "../targets/index.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const meta = JSON.parse(readFileSync(join(repoRoot, "plugin.meta.json"), "utf8"));
const REQUIRED_TOOL = "get_card";
const START_TIMEOUT_MS = 15_000;

const work = mkdtempSync(join(tmpdir(), "ideafy-plugin-verify-"));
// HOME for every run, so the launcher never finds the maintainer's own
// ~/Library/Application Support/ideafy/electron-exec.
const fakeHome = join(work, "home");
mkdirSync(fakeHome, { recursive: true });

function fail(message, hint) {
  console.error(`✗ ${message}`);
  if (hint) console.error(`  ${hint}`);
  rmSync(work, { recursive: true, force: true });
  process.exit(1);
}

const manifests = spawnSync(process.execPath, [join(repoRoot, "scripts", "build-manifests.mjs"), "--check"], {
  encoding: "utf8",
});
process.stdout.write(manifests.stdout);
if (manifests.status !== 0) {
  fail("manifests differ from what targets/ builds", "Run `node scripts/build-manifests.mjs` and commit the result.");
}

// The plugin hooks (Codex, Antigravity, OpenCode) against a fake server: policy delivered, a refused edit as
// exit 2, silence when the app is closed. Before the targets, so each target's
// own lines stay together.
const hooks = spawnSync(process.execPath, [join(repoRoot, "scripts", "verify-hooks.mjs")], { encoding: "utf8" });
process.stdout.write(hooks.stdout);
if (hooks.status !== 0) {
  process.stderr.write(hooks.stderr);
  fail("a plugin hook does not behave as its contract says", "Run `node scripts/verify-hooks.mjs` for the failing check.");
}

/** An installed Ideafy's Electron helper binary, or null. */
function installedElectron() {
  const apps = "/Applications";
  let names = [];
  try {
    names = readdirSync(apps).filter((name) => /^Ideafy.*\.app$/.test(name));
  } catch {
    return null;
  }
  for (const app of names) {
    const product = app.replace(/\.app$/, "");
    const helper = join(apps, app, "Contents", "Frameworks", `${product} Helper.app`, "Contents", "MacOS", `${product} Helper`);
    if (existsSync(helper)) return helper;
  }
  return null;
}

/** A fresh userData folder; with `electronExec`, the file the app would write. */
function userDataWith(name, electronExec) {
  const dir = join(work, `userdata-${name}`);
  mkdirSync(dir, { recursive: true });
  if (electronExec) writeFileSync(join(dir, "electron-exec"), `${electronExec}\n`);
  return dir;
}

/** Starts the server as the target's MCP config says and returns its tools, or null. */
async function startAndListTools(launch, userData) {
  const server = spawn(launch.command, launch.args, {
    cwd: launch.cwd,
    env: { ...process.env, HOME: fakeHome, IDEAFY_USER_DATA: userData, IDEAFY_MCP_LAUNCH_DEBUG: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stderr = "";
  server.stderr.on("data", (chunk) => (stderr += chunk));

  const tools = await new Promise((resolve) => {
    let buffer = "";
    const timer = setTimeout(() => resolve(null), START_TIMEOUT_MS);
    server.on("exit", () => {
      clearTimeout(timer);
      resolve(null);
    });
    server.stdout.on("data", (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id === 1) {
          server.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
          server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
        } else if (message.id === 2) {
          clearTimeout(timer);
          resolve(message.result?.tools ?? []);
        }
      }
    });
    server.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "verify-bundle", version: "0" },
        },
      }) + "\n",
    );
  });

  server.kill();
  return { tools, stderr };
}

async function expectStart(label, launch, userData, runtime) {
  const { tools, stderr } = await startAndListTools(launch, userData);
  if (!tools) {
    // The thrown message, not the source line Node prints above it.
    const reason = stderr
      .split("\n")
      .find((line) => /^\s*(\w*Error|\[ideafy-mcp\] Cannot)/.test(line) || /Could not locate/.test(line));
    fail(
      `${label}: MCP server did not start${reason ? `: ${reason.trim()}` : ""}`,
      "Copy the app's mcp-server/dist/index.js into mcp/, and keep the plugin free of dependencies.",
    );
  }
  if (!tools.some((tool) => tool.name === REQUIRED_TOOL)) {
    fail(`${label}: MCP server started but does not list ${REQUIRED_TOOL}`);
  }
  if (!stderr.includes(`[ideafy-mcp] runtime: ${runtime}`)) {
    fail(`${label}: expected the launcher to pick ${runtime}`, stderr.trim().split("\n")[0]);
  }
  console.log(`✓ ${label}: starts under ${runtime} (${tools.length} tools)`);
}

const electron = installedElectron();

for (const target of targets) {
  const pluginSrc = join(repoRoot, target.pluginDir);
  const at = (label) => `${target.label} · ${label}`;

  for (const file of ["package.json", "package-lock.json"]) {
    if (existsSync(join(pluginSrc, file))) {
      fail(
        `${target.pluginDir}/${file} is back`,
        "Older Ideafy builds run `npm ci` when it is there. Delete it; mcp/package.json carries the module type.",
      );
    }
  }

  const pluginRoot = join(work, `plugin-${target.id}`);
  cpSync(pluginSrc, pluginRoot, {
    recursive: true,
    filter: (src) => basename(src) !== "node_modules",
  });

  const configPath = join(pluginRoot, target.mcp.file.slice(target.pluginDir.length + 1));
  const server = JSON.parse(readFileSync(configPath, "utf8")).mcpServers[meta.name];
  if (!server) fail(`${target.mcp.file} has no ${meta.name} server`);
  const launch = target.mcp.launch(server, pluginRoot);

  await expectStart(at("no electron-exec file"), launch, userDataWith(`${target.id}-node`), "node");
  await expectStart(
    at("stale electron-exec"),
    launch,
    userDataWith(`${target.id}-stale`, join(work, "gone", "Ideafy Helper")),
    "node",
  );

  if (electron) {
    await expectStart(at("installed Ideafy"), launch, userDataWith(`${target.id}-electron`, electron), "electron");
  } else {
    console.log(`– ${at("installed Ideafy")}: skipped, no Ideafy*.app with a Helper binary under /Applications`);
  }

  // Neither runtime: a sentence the user can act on, not a stack trace.
  const none = spawnSync("/bin/sh", launch.args, {
    cwd: launch.cwd,
    env: { HOME: fakeHome, PATH: join(work, "no-bin"), IDEAFY_USER_DATA: userDataWith(`${target.id}-none`) },
    encoding: "utf8",
  });
  if (none.status !== 1 || !/open the Ideafy app once/.test(none.stderr)) {
    fail(
      `${at("neither runtime")}: expected exit 1 with the 'open the Ideafy app once' message`,
      `${none.status}: ${none.stderr.trim()}`,
    );
  }
  console.log(`✓ ${at("neither runtime")}: exits 1 with a clear message`);

  if (target.installCheck) {
    const result = await target.installCheck({ repoRoot, work, meta });
    if (result.skipped) console.log(`– ${at("real install")}: skipped, ${result.skipped}`);
    else if (!result.ok) fail(`${at("real install")}: ${result.detail}`);
    else console.log(`✓ ${at("real install")}: ${result.detail}`);
  }
}

rmSync(work, { recursive: true, force: true });
process.exit(0);
