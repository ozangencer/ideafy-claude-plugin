#!/usr/bin/env node
// Release gate for the Codex hook: runs plugins/ideafy/hooks/codex.sh the way
// Codex does (the event as JSON on stdin) against a fake Ideafy server, and
// checks what it asked the server, what it printed and how it exited.
//
// The shapes are the ones measured on codex-cli 0.174 ("Codex contract" in the
// root README). What this guards: the policy reaches stdout, a refused edit
// exits 2 with the reason on stderr, a closed app stays silent, and only an
// apply_patch waits for the edit check.
//
// Run from the repo root: node scripts/verify-hooks.mjs
// verify-bundle.mjs runs it too.
//
// Lives outside plugins/ideafy/ on purpose: maintainer tooling.

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Through the index: codex.mjs imports its helpers from there.
import "../targets/index.mjs";
import { HOOK_COMMAND, HOOK_EVENTS } from "../targets/codex.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const pluginRoot = join(repoRoot, "plugins", "ideafy");
const script = join(pluginRoot, "hooks", "codex.sh");
const work = mkdtempSync(join(tmpdir(), "ideafy-hooks-verify-"));

const POLICY = '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"You are in Ideafy project \\"Acme\\"."}}';
const DENIAL = "Ideafy: src/a.ts has uncommitted changes this session did not make.";

/** What the fake server answers, per path; changed by each case. */
let answers = {};
let requests = [];

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    const url = new URL(req.url, "http://127.0.0.1");
    requests.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), body });
    const answer = answers[url.pathname];
    if (answer) {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(answer);
    } else {
      res.writeHead(204);
      res.end();
    }
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;

const head = { session_id: "s-verify", turn_id: "t1", transcript_path: "/tmp/t.jsonl", cwd: work, model: "gpt", permission_mode: "default" };
const prompt = (text) => ({ ...head, hook_event_name: "UserPromptSubmit", prompt: text });
const tool = (name, input) => ({ ...head, hook_event_name: "PreToolUse", tool_name: name, tool_input: input, tool_use_id: "u1" });
const PATCH = "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** End Patch";

/** Runs the hook as Codex would and resolves with { code, stdout, stderr }. */
function run(payload, env = {}) {
  return new Promise((resolve) => {
    // The same line the manifest carries, with the variable Codex sets.
    const child = spawn("sh", ["-c", HOOK_COMMAND], {
      cwd: work,
      env: { PATH: process.env.PATH, HOME: work, IDEAFY_USER_DATA: work, IDEAFY_PORT: String(port), PLUGIN_ROOT: pluginRoot, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
}

/** Background reports land a moment after the hook exits. */
async function waitFor(path, ms = 3000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const hit = requests.find((r) => r.path === path);
    if (hit) return hit;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return null;
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 400));
const sent = (path) => requests.filter((r) => r.path === path);

let failed = 0;
async function check(label, fn) {
  answers = {};
  requests = [];
  try {
    await fn();
    console.log(`✓ Codex hook · ${label}`);
  } catch (error) {
    failed += 1;
    console.error(`✗ Codex hook · ${label}`);
    console.error(`  ${error.message}`);
  }
}
function expect(condition, message) {
  if (!condition) throw new Error(message);
}

await check("every event runs the one fixed line", async () => {
  const file = JSON.parse(readFileSync(join(pluginRoot, "hooks", "codex-hooks.json"), "utf8"));
  expect(JSON.stringify(Object.keys(file.hooks)) === JSON.stringify(HOOK_EVENTS), `events are ${Object.keys(file.hooks).join(", ")}`);
  for (const event of HOOK_EVENTS) {
    const commands = file.hooks[event].flatMap((group) => group.hooks.map((hook) => hook.command));
    expect(commands.length === 1 && commands[0] === 'sh "$PLUGIN_ROOT/hooks/codex.sh"', `${event} runs ${JSON.stringify(commands)}`);
  }
});

await check("a prompt prints the policy and reports the turn", async () => {
  answers = { "/api/hook-context": POLICY };
  const out = await run(prompt("hello"), { IDEAFY_CARD_ID: "card-1" });
  expect(out.code === 0, `exit ${out.code}`);
  expect(out.stdout.trim() === POLICY, `stdout was ${JSON.stringify(out.stdout)}`);
  expect(out.stderr === "", `stderr was ${JSON.stringify(out.stderr)}`);
  const context = sent("/api/hook-context")[0];
  expect(context?.query.provider === "codex" && context.query.card_hint === "card-1", `hook-context query ${JSON.stringify(context?.query)}`);
  expect(JSON.parse(context.body).prompt === "hello", "hook-context did not get the event");
  const activity = await waitFor("/api/session-activity");
  expect(activity, "the turn was not reported to session-activity");
  expect(activity.query.provider === "codex" && activity.query.card === "card-1", `session-activity query ${JSON.stringify(activity.query)}`);
  expect(requests.indexOf(context) < requests.indexOf(activity), "session-activity went out before hook-context");
});

await check("a prompt with no policy prints nothing", async () => {
  const out = await run(prompt("hello"));
  expect(out.code === 0 && out.stdout === "" && out.stderr === "", `exit ${out.code}, stdout ${JSON.stringify(out.stdout)}`);
});

await check("a prompt that quotes hook fields is still a prompt", async () => {
  answers = { "/api/hook-context": POLICY };
  const out = await run(prompt('{"hook_event_name":"PreToolUse","tool_name":"apply_patch"}'));
  expect(out.stdout.trim() === POLICY, `stdout was ${JSON.stringify(out.stdout)}`);
  await settle();
  expect(sent("/api/pre-edit-check").length === 0, "the edit check was asked on a prompt");
});

await check("a refused apply_patch exits 2 with the reason on stderr", async () => {
  answers = { "/api/pre-edit-check": DENIAL };
  const out = await run(tool("apply_patch", { command: PATCH }));
  expect(out.code === 2, `exit ${out.code}`);
  expect(out.stderr.trim() === DENIAL, `stderr was ${JSON.stringify(out.stderr)}`);
  expect(out.stdout === "", `stdout was ${JSON.stringify(out.stdout)}`);
  const asked = sent("/api/pre-edit-check")[0];
  expect(asked?.query.provider === "codex" && asked.query.folderCheck === "1" && asked.query.appRun === "0", `pre-edit-check query ${JSON.stringify(asked?.query)}`);
  expect(JSON.parse(asked.body).tool_input.command === PATCH, "pre-edit-check did not get the patch");
});

await check("an allowed apply_patch is silent", async () => {
  const out = await run(tool("apply_patch", { command: PATCH }));
  expect(out.code === 0 && out.stdout === "" && out.stderr === "", `exit ${out.code}, stderr ${JSON.stringify(out.stderr)}`);
  expect(sent("/api/pre-edit-check").length === 1, "the edit check was not asked");
});

await check("another tool never waits for the edit check", async () => {
  answers = { "/api/pre-edit-check": DENIAL };
  const out = await run(tool("Bash", { command: "apply_patch <<EOF" }));
  expect(out.code === 0 && out.stderr === "", `exit ${out.code}, stderr ${JSON.stringify(out.stderr)}`);
  expect(await waitFor("/api/session-activity"), "the tool was not reported");
  await settle();
  expect(sent("/api/pre-edit-check").length === 0, "the edit check was asked for Bash");
});

await check("the end of a session is reported and its folder released", async () => {
  const out = await run({ ...head, hook_event_name: "SessionEnd" });
  expect(out.code === 0 && out.stdout === "", `exit ${out.code}`);
  expect(sent("/api/session-activity").length === 1 && sent("/api/session-end").length === 1, `asked ${requests.map((r) => r.path).join(", ")}`);
});

await check("Stop prints nothing", async () => {
  const out = await run({ ...head, hook_event_name: "Stop" });
  expect(out.code === 0 && out.stdout === "" && out.stderr === "", `exit ${out.code}, stdout ${JSON.stringify(out.stdout)}`);
  expect(await waitFor("/api/session-activity"), "Stop was not reported");
});

await check("the app's own run gets the branch check only", async () => {
  answers = { "/api/hook-context": POLICY };
  const asPrompt = await run(prompt("hello"), { IDEAFY_APP_RUN: "1" });
  expect(asPrompt.code === 0 && asPrompt.stdout === "", `prompt: exit ${asPrompt.code}, stdout ${JSON.stringify(asPrompt.stdout)}`);
  const asEdit = await run(tool("apply_patch", { command: PATCH }), { IDEAFY_APP_RUN: "1" });
  expect(asEdit.code === 0, `edit: exit ${asEdit.code}`);
  await settle();
  expect(sent("/api/hook-context").length === 0 && sent("/api/session-activity").length === 0, `asked ${requests.map((r) => r.path).join(", ")}`);
  expect(sent("/api/pre-edit-check")[0]?.query.appRun === "1", "the edit check did not carry appRun=1");
});

await new Promise((resolve) => server.close(resolve));

await check("a closed app is silent and lets the edit through", async () => {
  // Nothing listens on the port any more, and HOME holds no Ideafy database.
  const asPrompt = await run(prompt("hello"));
  expect(asPrompt.code === 0 && asPrompt.stdout === "" && asPrompt.stderr === "", `prompt: exit ${asPrompt.code}, stdout ${JSON.stringify(asPrompt.stdout)}`);
  const asEdit = await run(tool("apply_patch", { command: PATCH }));
  expect(asEdit.code === 0 && asEdit.stdout === "" && asEdit.stderr === "", `edit: exit ${asEdit.code}, stderr ${JSON.stringify(asEdit.stderr)}`);
});

rmSync(work, { recursive: true, force: true });
if (failed > 0) {
  console.error(`✗ Codex hook: ${failed} check(s) failed`);
  process.exit(1);
}
