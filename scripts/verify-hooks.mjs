#!/usr/bin/env node
// Release gate for the plugin hooks (Codex, Antigravity, OpenCode). For Codex it runs plugins/ideafy/hooks/codex.sh the way
// Codex does (the event as JSON on stdin) against a fake Ideafy server, and
// checks what it asked the server, what it printed and how it exited.
//
// The shapes are the ones measured on codex-cli 0.174 ("Codex contract" in the
// root README). What this guards: the policy reaches stdout, a refused edit
// exits 2 with the reason on stderr, a closed app stays silent, and only an
// apply_patch waits for the edit check.
//
// The fake server keeps the app's hook-proof contract (IDE-989, the app's
// lib/api-secret.ts): every case runs with a known <userData>/api-secret, a
// request without a valid x-ideafy-hook-proof gets 403, and a valid one gets
// x-ideafy-server-proof back. A "squatter" mode answers without that proof,
// like whatever else listens on a stale port.
//
// Run from the repo root: node scripts/verify-hooks.mjs
// verify-bundle.mjs runs it too.
//
// Lives outside plugins/ideafy/ on purpose: maintainer tooling.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Through the index: codex.mjs imports its helpers from there.
import "../targets/index.mjs";
import { HOOK_COMMAND, HOOK_EVENTS } from "../targets/codex.mjs";
import { hookCommand as agyCommand, HOOK_EVENTS as AGY_EVENTS } from "../targets/antigravity.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const pluginRoot = join(repoRoot, "plugins", "ideafy");
const script = join(pluginRoot, "hooks", "codex.sh");
const work = mkdtempSync(join(tmpdir(), "ideafy-hooks-verify-"));

const POLICY = '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"You are in Ideafy project \\"Acme\\"."}}';
const DENIAL = "Ideafy: src/a.ts has uncommitted changes this session did not make.";

// The launch secret the app writes on every launch; the hooks read it from
// IDEAFY_USER_DATA, which every case points at `work`.
const SECRET = "verify-hooks-secret";
const secretFile = join(work, "api-secret");
writeFileSync(secretFile, `${SECRET}\n`, { mode: 0o600 });
const tag = (label, nonce) => createHash("sha256").update(`${SECRET}\n${label}\n${nonce}`).digest("hex");

/** What the fake server answers, per path; changed by each case. */
let answers = {};
let requests = [];
/** true: answer like a stray server on the port, with no server proof. */
let squatter = false;

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    const url = new URL(req.url, "http://127.0.0.1");
    const proof = String(req.headers["x-ideafy-hook-proof"] ?? "");
    requests.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), body, proof });
    const headers = {};
    if (!squatter) {
      const [nonce, sent] = proof.split(".");
      if (!/^[0-9a-f]{32}$/.test(nonce ?? "") || sent !== tag("hook", nonce)) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end('{"error":"Forbidden","reason":"bad-hook-proof"}');
        return;
      }
      headers["x-ideafy-server-proof"] = tag("server", nonce);
    }
    const answer = answers[url.pathname];
    if (answer) {
      res.writeHead(200, { "Content-Type": "text/plain", ...headers });
      res.end(answer);
    } else {
      res.writeHead(204, headers);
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
  squatter = false;
  try {
    await fn();
    console.log(`✓ hook · ${label}`);
  } catch (error) {
    failed += 1;
    console.error(`✗ hook · ${label}`);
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

await check("a server without the proof gets nothing printed", async () => {
  squatter = true;
  answers = { "/api/hook-context": POLICY, "/api/pre-edit-check": DENIAL };
  const asPrompt = await run(prompt("hello"));
  expect(asPrompt.code === 0 && asPrompt.stdout === "" && asPrompt.stderr === "", `prompt: exit ${asPrompt.code}, stdout ${JSON.stringify(asPrompt.stdout)}`);
  const asEdit = await run(tool("apply_patch", { command: PATCH }));
  expect(asEdit.code === 0 && asEdit.stderr === "", `edit: exit ${asEdit.code}, stderr ${JSON.stringify(asEdit.stderr)}`);
  expect(sent("/api/hook-context")[0]?.proof && !sent("/api/hook-context")[0].proof.includes(SECRET), "the proof was missing or carried the raw secret");
});


// ---------------------------------------------------------------------------
// Antigravity (IDE-904): hooks/antigravity.sh, run the way agy runs it, with
// agy's camelCase payload. agy hooks are synchronous and read stdout as JSON.
// ---------------------------------------------------------------------------

const AGY_POLICY = '{"injectSteps":[{"systemMessage":{"systemMessage":"You are in Ideafy project \\"Acme\\"."}}]}';
const AGY_DENIAL = '{"decision":"deny","reason":"Ideafy: src/a.ts has uncommitted changes this session did not make."}';
// As agy 1.4.8 sends them: no hookEventName, no cwd (the event is the argument).
const agyHead = { conversationId: "c-verify", workspacePaths: [work], modelName: "gemini", lastUserInput: "hello" };
const invocation = (n) => ({ ...agyHead, invocationNum: n, initialNumSteps: 1 });
const agyTool = (name, args) => ({ ...agyHead, stepIdx: 1, toolCall: { name, args } });
const eventOf = (payload) => ("invocationNum" in payload ? "PreInvocation" : "toolCall" in payload ? "PreToolUse" : "Stop");

function runAgy(payload, env = {}, cwd = join(work, "plain")) {
  return new Promise((resolve) => {
    // The manifest's line; PLUGIN_ROOT left unset, so its fallback is what runs.
    const fakeHome = join(work, "agy-home");
    const staged = join(fakeHome, ".gemini", "config", "plugins");
    mkdirSync(staged, { recursive: true });
    try { symlinkSync(pluginRoot, join(staged, "ideafy")); } catch { /* already linked */ }
    mkdirSync(cwd, { recursive: true });
    const child = spawn("sh", ["-c", agyCommand(eventOf(payload))], {
      cwd,
      env: { PATH: process.env.PATH, HOME: fakeHome, IDEAFY_USER_DATA: work, IDEAFY_PORT: String(port), ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
}

await check("agy: every event runs the one fixed line with a 5 s timeout", async () => {
  const file = JSON.parse(readFileSync(join(pluginRoot, "hooks.json"), "utf8"));
  const group = file.ideafy ?? {};
  expect(JSON.stringify(Object.keys(group)) === JSON.stringify(AGY_EVENTS), `events ${JSON.stringify(Object.keys(group))}`);
  for (const event of AGY_EVENTS) {
    const handlers = group[event].flatMap((h) => (h.hooks ? h.hooks : [h]));
    expect(handlers.length === 1 && handlers[0].command === agyCommand(event) && handlers[0].timeout === 5, `${event}: ${JSON.stringify(handlers)}`);
  }
});

await check("agy: the policy is printed on a turn's first call", async () => {
  answers = { "/api/hook-context": AGY_POLICY };
  const out = await runAgy(invocation(0));
  expect(out.code === 0 && out.stdout.trim() === AGY_POLICY, `exit ${out.code}, stdout ${JSON.stringify(out.stdout)}`);
  const context = sent("/api/hook-context")[0];
  expect(context?.query.provider === "antigravity" && context.query.event === "PreInvocation", `hook-context query ${JSON.stringify(context?.query)}`);
  const activity = await waitFor("/api/session-activity");
  expect(activity?.query.provider === "antigravity" && activity.query.event === "PreInvocation" && /^\d*$/.test(activity.query.pid ?? ""), `session-activity query ${JSON.stringify(activity?.query)}`);
});

await check("agy: a terminal opened from a card names it, with nothing but id characters", async () => {
  answers = { "/api/hook-context": AGY_POLICY };
  await runAgy(invocation(0), { IDEAFY_CARD_ID: "card-1&x=$(id)" });
  expect(sent("/api/hook-context")[0]?.query.card_hint === "card-1xid", `hook-context query ${JSON.stringify(sent("/api/hook-context")[0]?.query)}`);
  const activity = await waitFor("/api/session-activity");
  expect(activity?.query.card === "card-1xid", `session-activity query ${JSON.stringify(activity?.query)}`);
});

await check("agy: run from the plugin folder with no PLUGIN_ROOT, the script is found by cwd", async () => {
  answers = { "/api/hook-context": AGY_POLICY };
  const out = await runAgy(invocation(0), {}, pluginRoot);
  expect(out.code === 0 && out.stdout.trim() === AGY_POLICY, `exit ${out.code}, stdout ${JSON.stringify(out.stdout)}, stderr ${JSON.stringify(out.stderr)}`);
});

await check("agy: a later call of the turn prints an empty answer when the server says 204", async () => {
  const out = await runAgy(invocation(2));
  expect(out.code === 0 && out.stdout.trim() === "{}", `stdout ${JSON.stringify(out.stdout)}`);
});

await check("agy: a refused write_file comes back as the deny JSON", async () => {
  answers = { "/api/pre-edit-check": AGY_DENIAL };
  const out = await runAgy(agyTool("write_file", { Path: "src/a.ts", Content: "x" }));
  expect(out.code === 0 && out.stdout.trim() === AGY_DENIAL, `exit ${out.code}, stdout ${JSON.stringify(out.stdout)}`);
  const asked = sent("/api/pre-edit-check")[0];
  expect(asked?.query.provider === "antigravity" && asked.query.folderCheck === "1" && asked.query.appRun === "0", `pre-edit-check query ${JSON.stringify(asked?.query)}`);
});

await check("agy: a clean edit and any other tool are allowed; only file tools are checked", async () => {
  const edit = await runAgy(agyTool("edit_file", { Path: "src/a.ts", Target: "a", Replacement: "b" }));
  expect(edit.stdout.trim() === '{"decision":"allow"}', `edit stdout ${JSON.stringify(edit.stdout)}`);
  requests = [];
  const other = await runAgy(agyTool("run_command", { CommandLine: "ls" }));
  expect(other.stdout.trim() === '{"decision":"allow"}', `run_command stdout ${JSON.stringify(other.stdout)}`);
  await settle();
  expect(sent("/api/pre-edit-check").length === 0, "run_command asked the edit check");
});

await check("agy: the app's own run gets the branch check only", async () => {
  answers = { "/api/hook-context": AGY_POLICY };
  const asPrompt = await runAgy(invocation(0), { IDEAFY_APP_RUN: "1" });
  expect(asPrompt.stdout.trim() === "{}", `prompt stdout ${JSON.stringify(asPrompt.stdout)}`);
  await runAgy(agyTool("write_file", { Path: "src/a.ts", Content: "x" }), { IDEAFY_APP_RUN: "1" });
  await settle();
  expect(sent("/api/hook-context").length === 0 && sent("/api/session-activity").length === 0, `asked ${requests.map((r) => r.path).join(", ")}`);
  expect(sent("/api/pre-edit-check")[0]?.query.appRun === "1", "the edit check did not carry appRun=1");
});

await check("agy: a server without the proof gets nothing printed", async () => {
  squatter = true;
  answers = { "/api/hook-context": AGY_POLICY, "/api/pre-edit-check": AGY_DENIAL };
  const asPrompt = await runAgy(invocation(0));
  expect(asPrompt.code === 0 && asPrompt.stdout.trim() === "{}", `prompt: exit ${asPrompt.code}, stdout ${JSON.stringify(asPrompt.stdout)}`);
  const asEdit = await runAgy(agyTool("write_file", { Path: "src/a.ts", Content: "x" }));
  expect(asEdit.code === 0 && asEdit.stdout.trim() === '{"decision":"allow"}', `edit: exit ${asEdit.code}, stdout ${JSON.stringify(asEdit.stdout)}`);
});

// ---------------------------------------------------------------------------
// OpenCode (IDE-913): plugins/ideafy/opencode/index.js, imported in Node and
// called with the inputs measured on opencode 1.19.6 (V1), then a fake V2 ctx.
// The module throws to refuse a tool and pushes the policy as a message part.
// ---------------------------------------------------------------------------

const { default: ocPlugin } = await import(pathToFileURL(join(pluginRoot, "opencode", "index.js")).href);
const ocEnv = (extra = {}) => ({ HOME: work, IDEAFY_USER_DATA: work, IDEAFY_PORT: String(port), ...extra });
const OC_POLICY_TEXT = 'You are in Ideafy project "Acme".';
const OC_PATCH = `*** Begin Patch\n*** Update File: ${work}/src/a.ts\n@@\n-a\n+b\n*** End Patch\n*** Begin Patch\n*** Add File: ${work}/src/b.ts\n+b\n*** End Patch`;
const ocMessage = (text) => ({
  input: { sessionID: "ses_verify", messageID: "msg_1", agent: "build" },
  output: { message: { id: "msg_1" }, parts: [{ id: "prt_1", sessionID: "ses_verify", messageID: "msg_1", type: "text", text }] },
});
async function ocRefusal(hooks, tool, args) {
  try {
    await hooks["tool.execute.before"]({ tool, sessionID: "ses_verify", callID: "call_1" }, { args });
    return null;
  } catch (error) {
    return error;
  }
}

await check("opencode: the module exports one default with server() and setup()", async () => {
  expect(ocPlugin?.id === "ideafy" && typeof ocPlugin.server === "function" && typeof ocPlugin.setup === "function", `default is ${JSON.stringify(Object.keys(ocPlugin ?? {}))}`);
  const named = Object.keys(await import(pathToFileURL(join(pluginRoot, "opencode", "index.js")).href)).filter((k) => k !== "default" && k !== "mcpEntry");
  expect(named.length === 0, `extra exports ${named.join(", ")}`);
});

await check("opencode: the config hook registers ideafy from the manifest's launch line", async () => {
  const hooks = await ocPlugin.server({ directory: work }, {}, ocEnv());
  const cfg = { mcp: { other: { type: "local", command: ["x"] } } };
  await hooks.config(cfg);
  expect(cfg.skills?.paths?.length === 1 && cfg.skills.paths[0].endsWith("/skills"), `skills folder: ${JSON.stringify(cfg.skills)}`);
  const manifest = JSON.parse(readFileSync(join(pluginRoot, ".opencode-plugin", "plugin.json"), "utf8"));
  const line = manifest.mcpServers.ideafy;
  expect(cfg.mcp.other && cfg.mcp.ideafy?.type === "local" && cfg.mcp.ideafy.enabled === true, `mcp ${JSON.stringify(cfg.mcp)}`);
  expect(JSON.stringify(cfg.mcp.ideafy.command) === JSON.stringify([line.command, join(pluginRoot, "mcp", "launch.sh")]), `command ${JSON.stringify(cfg.mcp.ideafy.command)}`);
});

await check("opencode: a message gets the policy as a synthetic part, then the turn is reported", async () => {
  answers = { "/api/hook-context": POLICY };
  const hooks = await ocPlugin.server({ directory: work }, {}, ocEnv({ IDEAFY_CARD_ID: "card-1" }));
  const { input, output } = ocMessage("hello");
  await hooks["chat.message"](input, output);
  const added = output.parts[1];
  expect(output.parts.length === 2 && added.type === "text" && added.synthetic === true && added.text === OC_POLICY_TEXT, `parts ${JSON.stringify(output.parts)}`);
  expect(/^prt_/.test(added.id) && added.messageID === "msg_1" && added.sessionID === "ses_verify", `part ${JSON.stringify(added)}`);
  const context = sent("/api/hook-context")[0];
  expect(context?.query.provider === "opencode" && context.query.card_hint === "card-1", `hook-context query ${JSON.stringify(context?.query)}`);
  const body = JSON.parse(context.body);
  expect(body.prompt === "hello" && body.session_id === "ses_verify" && body.cwd === work && body.hook_event_name === "UserPromptSubmit", `hook-context body ${context.body}`);
  const activity = await waitFor("/api/session-activity");
  expect(activity?.query.provider === "opencode" && activity.query.pid === String(process.pid), `session-activity query ${JSON.stringify(activity?.query)}`);
  expect(requests.indexOf(context) < requests.indexOf(activity), "session-activity went out before hook-context");
});

await check("opencode: a plain-text policy (the server's Claude path) is added as it came", async () => {
  answers = { "/api/hook-context": "<system-reminder>policy</system-reminder>" };
  const hooks = await ocPlugin.server({ directory: work }, {}, ocEnv());
  const { input, output } = ocMessage("hello");
  await hooks["chat.message"](input, output);
  expect(output.parts[1]?.text === "<system-reminder>policy</system-reminder>", `parts ${JSON.stringify(output.parts)}`);
});

await check("opencode: no policy adds no part", async () => {
  const hooks = await ocPlugin.server({ directory: work }, {}, ocEnv());
  const { input, output } = ocMessage("hello");
  await hooks["chat.message"](input, output);
  expect(output.parts.length === 1, `parts ${JSON.stringify(output.parts)}`);
});

await check("opencode: write, edit and a two-file apply_patch go to the edit check as the app reads them", async () => {
  const hooks = await ocPlugin.server({ directory: work }, {}, ocEnv());
  expect((await ocRefusal(hooks, "write", { filePath: `${work}/src/a.ts`, content: "x" })) === null, "write was refused on 204");
  expect((await ocRefusal(hooks, "edit", { filePath: `${work}/src/a.ts`, oldString: "a", newString: "b" })) === null, "edit was refused on 204");
  expect((await ocRefusal(hooks, "apply_patch", { patchText: OC_PATCH })) === null, "apply_patch was refused on 204");
  const asked = sent("/api/pre-edit-check").map((r) => ({ query: r.query, body: JSON.parse(r.body) }));
  expect(asked.length === 3, `asked ${asked.length} time(s)`);
  expect(asked.every((a) => a.query.provider === "opencode" && a.query.folderCheck === "1" && a.query.appRun === "0"), `queries ${JSON.stringify(asked.map((a) => a.query))}`);
  const [w, e, p] = asked.map((a) => a.body);
  expect(w.tool_name === "Write" && w.tool_input.file_path === `${work}/src/a.ts` && w.tool_input.content === "x" && !("filePath" in w.tool_input), `write ${JSON.stringify(w)}`);
  expect(e.tool_name === "Edit" && e.tool_input.file_path === `${work}/src/a.ts` && e.tool_input.oldString === "a", `edit ${JSON.stringify(e)}`);
  expect(p.tool_name === "apply_patch" && p.tool_input.patch === OC_PATCH && p.hook_event_name === "PreToolUse" && p.session_id === "ses_verify", `apply_patch ${JSON.stringify(p)}`);
});

await check("opencode: a refusal throws with the reason, JSON or plain text", async () => {
  const hooks = await ocPlugin.server({ directory: work }, {}, ocEnv());
  answers = { "/api/pre-edit-check": JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: DENIAL } }) };
  const asJson = await ocRefusal(hooks, "edit", { filePath: `${work}/src/a.ts`, oldString: "a", newString: "b" });
  expect(asJson?.message === DENIAL, `JSON refusal ${asJson?.message}`);
  answers = { "/api/pre-edit-check": DENIAL };
  const asText = await ocRefusal(hooks, "apply_patch", { patchText: OC_PATCH });
  expect(asText?.message === DENIAL, `text refusal ${asText?.message}`);
});

await check("opencode: another tool is reported and never waits for the edit check", async () => {
  answers = { "/api/pre-edit-check": DENIAL };
  const hooks = await ocPlugin.server({ directory: work }, {}, ocEnv());
  expect((await ocRefusal(hooks, "bash", { command: "ls" })) === null, "bash was refused");
  const activity = await waitFor("/api/session-activity");
  expect(JSON.parse(activity?.body ?? "{}").tool_name === "bash", "bash was not reported");
  await settle();
  expect(sent("/api/pre-edit-check").length === 0, "the edit check was asked for bash");
});

await check("opencode: session events are reported as the app names them; others are dropped", async () => {
  const hooks = await ocPlugin.server({ directory: work }, {}, ocEnv());
  await hooks.event({ event: { type: "session.created", properties: { info: { id: "ses_verify" } } } });
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_verify" } } });
  await hooks.event({ event: { type: "message.updated", properties: { sessionID: "ses_verify" } } });
  await settle();
  const names = sent("/api/session-activity").map((r) => JSON.parse(r.body).hook_event_name).sort();
  expect(JSON.stringify(names) === JSON.stringify(["SessionStart", "Stop"]), `reported ${JSON.stringify(names)}`);
});

await check("opencode: a permission or a question and its answer are reported", async () => {
  const hooks = await ocPlugin.server({ directory: work }, {}, ocEnv());
  for (const type of ["permission.asked", "permission.replied", "question.asked", "question.rejected"]) {
    await hooks.event({ event: { type, properties: { sessionID: "ses_verify" } } });
  }
  await settle();
  const names = sent("/api/session-activity").map((r) => JSON.parse(r.body).hook_event_name).sort();
  expect(JSON.stringify(names) === JSON.stringify(["PermissionReplied", "PermissionReplied", "PermissionRequest", "PermissionRequest"]), `reported ${JSON.stringify(names)}`);
});

await check("opencode: leaving the plan agent marks the turn as an approved plan, once", async () => {
  answers = { "/api/hook-context": POLICY };
  const hooks = await ocPlugin.server({ directory: work }, {}, ocEnv());
  for (const agent of ["plan", "plan", "build", "build"]) {
    const { input, output } = ocMessage("hello");
    await hooks["chat.message"]({ ...input, agent }, output);
  }
  await settle(); // the turn reports, so none lands in the next check
  const flags = sent("/api/hook-context").map((r) => JSON.parse(r.body).plan_approved === true);
  expect(JSON.stringify(flags) === JSON.stringify([false, false, true, false]), `flags ${JSON.stringify(flags)}`);
});

await check("opencode: the app's own run gets the branch check only", async () => {
  answers = { "/api/hook-context": POLICY };
  const hooks = await ocPlugin.server({ directory: work }, {}, ocEnv({ IDEAFY_APP_RUN: "1" }));
  const { input, output } = ocMessage("hello");
  await hooks["chat.message"](input, output);
  expect(output.parts.length === 1, "the app's run got a policy");
  await ocRefusal(hooks, "write", { filePath: `${work}/src/a.ts`, content: "x" });
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_verify" } } });
  await settle();
  expect(sent("/api/hook-context").length === 0 && sent("/api/session-activity").length === 0, `asked ${requests.map((r) => r.path).join(", ")}`);
  expect(sent("/api/pre-edit-check")[0]?.query.appRun === "1", "the edit check did not carry appRun=1");
});

/** The parts of OpenCode 2's plugin context the module uses, shaped as measured on 2.6.7. */
function ocV2Ctx(agents = []) {
  const hooks = {};
  const servers = {};
  const queue = [];
  let listed = 0;
  const skills = { "product-narrative": { id: "product-narrative", content: "the user's own" } };
  let wake = () => {};
  return {
    hooks,
    servers,
    skills,
    listed: () => listed,
    emit: (type, data) => { queue.push({ type, data }); wake(); },
    ctx: {
      location: { directory: work },
      session: { hook: async (name, fn) => (hooks[name] = fn), get: async () => ({ agent: agents.shift() }) },
      tool: { hook: async (name, fn) => (hooks[name] = fn) },
      mcp: {
        transform: async (fn) => fn({ set: (name, config) => (servers[name] = config) }),
        list: async () => ({ data: [{ name: "ideafy", status: { status: (listed += 1) < 3 ? "pending" : "connected" } }] }),
      },
      skill: {
        transform: async (fn) => fn({ get: (id) => skills[id], add: (skill) => (skills[skill.id] = skill) }),
      },
      event: {
        async *subscribe({ types, signal }) {
          signal.addEventListener("abort", () => wake());
          while (!signal.aborted) {
            while (queue.length) { const event = queue.shift(); if (types.includes(event.type)) yield event; }
            await new Promise((resolve) => (wake = resolve));
          }
        },
      },
    },
  };
}
const V2_PRIVATE = ["bun", "opencode", "serve", "--stdio"];
const V2_SHARED = ["bun", "opencode", "serve", "--service"];
await check("opencode V2: MCP entry, policy in the instructions, refused edit", async () => {
  const v2 = ocV2Ctx();
  const stop = await ocPlugin.setup(v2.ctx, ocEnv({ IDEAFY_CARD_ID: "card-7" }), V2_PRIVATE);
  expect(v2.servers.ideafy?.command?.[1] === join(pluginRoot, "mcp", "launch.sh") && v2.servers.ideafy.codemode === false, `server ${JSON.stringify(v2.servers)}`);
  answers = { "/api/hook-context": POLICY, "/api/pre-edit-check": DENIAL };
  const prompt = { sessionID: "ses_v2", messageID: "msg_1", prompt: { text: "hello", files: [] }, delivery: "steer" };
  await v2.hooks.prompt(prompt);
  expect(v2.skills["ideafy-workflow"]?.description?.startsWith("Use Ideafy"), "ideafy-workflow was not registered");
  expect(v2.skills["product-narrative"].content === "the user's own", "the user's own skill was replaced");
  expect(v2.listed() === 3, `the first turn did not wait for the board tools (${v2.listed()} looks)`);
  expect(prompt.prompt.text === "hello", "the user's own text was changed");
  const call = { sessionID: "ses_v2", system: [] };
  await v2.hooks.context(call);
  expect(call.system[0]?.text === OC_POLICY_TEXT, `system ${JSON.stringify(call.system)}`);
  const other = { sessionID: "ses_other", system: [] };
  await v2.hooks.context(other);
  expect(other.system.length === 0, "another session got this one's policy");
  for (const [tool, input] of [["write", { path: "a.ts", content: "x" }], ["edit", { path: "a.ts" }], ["patch", { patchText: OC_PATCH }]]) {
    let refused = null;
    try { await v2.hooks["execute.before"]({ sessionID: "ses_v2", tool, input }); } catch (error) { refused = error; }
    expect(refused?.message === DENIAL, `${tool}: refusal ${refused?.message}`);
  }
  expect(JSON.parse(sent("/api/pre-edit-check")[0].body).tool_input.file_path === "a.ts", "write's path did not reach the check");
  expect(sent("/api/hook-context")[0]?.query.card_hint === "card-7", "the card hint is missing");
  stop();
});

await check("opencode V2: turn ends, waits and an approved plan are reported, for its own sessions only", async () => {
  answers = {};
  const v2 = ocV2Ctx([undefined, "build"]);
  const stop = await ocPlugin.setup(v2.ctx, ocEnv(), V2_PRIVATE);
  const say = (text) => v2.hooks.prompt({ sessionID: "ses_v2", prompt: { text } });
  await say("plan it");
  v2.emit("session.step.started", { sessionID: "ses_v2", agent: "plan" });
  v2.emit("permission.asked", { id: "p1", sessionID: "ses_v2", action: "shell" });
  v2.emit("form.created", { form: { id: "f1", sessionID: "ses_v2" } });
  v2.emit("form.replied", { id: "f1", sessionID: "ses_v2" });
  v2.emit("session.execution.succeeded", { sessionID: "ses_v2" });
  v2.emit("session.execution.succeeded", { sessionID: "ses_elsewhere" });
  await settle();
  const names = sent("/api/session-activity").map((r) => JSON.parse(r.body).hook_event_name);
  expect(["PermissionRequest", "PermissionReplied", "Stop"].every((n) => names.includes(n)), `events ${names.join(", ")}`);
  expect(sent("/api/session-activity").every((r) => JSON.parse(r.body).session_id === "ses_v2"), "another folder's session was reported");
  await say("go");
  const turns = sent("/api/hook-context").map((r) => JSON.parse(r.body).plan_approved === true);
  expect(turns.length === 2 && !turns[0] && turns[1], `plan_approved ${turns.join(", ")}`);
  stop();
  await settle();
});

await check("opencode V2: the shared service's own marks and process id are not a session's", async () => {
  answers = { "/api/hook-context": POLICY };
  const v2 = ocV2Ctx();
  const stop = await ocPlugin.setup(v2.ctx, ocEnv({ IDEAFY_APP_RUN: "1", IDEAFY_CARD_ID: "card-7" }), V2_SHARED);
  await v2.hooks.prompt({ sessionID: "ses_v2", prompt: { text: "hello" } });
  await settle();
  expect(sent("/api/hook-context").length === 1, "a terminal session was taken for the app's own run");
  expect(requests.every((r) => !r.query.pid && !r.query.card && !r.query.card_hint), `queries ${JSON.stringify(requests.map((r) => r.query))}`);
  stop();
});

await check("opencode V2: a starting service leaves the app's runs alone, until the user goes on with one", async () => {
  answers = {};
  const marks = await import(pathToFileURL(join(pluginRoot, "opencode", "core.js")).href);
  const env = ocEnv();
  const run = ocV2Ctx();
  const stopRun = await ocPlugin.setup(run.ctx, ocEnv({ IDEAFY_APP_RUN: "1" }), V2_PRIVATE);
  await run.hooks.context({ sessionID: "ses_run", system: [] });
  expect(marks.runPid("ses_run", env) === process.pid, `the app's run is marked ${marks.runPid("ses_run", env)}`);
  stopRun();

  const interrupted = [];
  const v2 = ocV2Ctx();
  v2.ctx.session.interrupt = async ({ sessionID }) => interrupted.push(sessionID);
  const stop = await ocPlugin.setup(v2.ctx, env, V2_SHARED);
  let ended = null;
  const taken = v2.hooks.context({ sessionID: "ses_run", system: [] }).catch((error) => (ended = error));
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(ended === null && interrupted.length === 0, "a run still at work was touched");
  marks.markRun("ses_run", env, 0);
  await taken;
  expect(ended && interrupted.join() === "ses_run", "a run that is over went on in the service");
  await v2.hooks.context({ sessionID: "ses_terminal", system: [] });
  await v2.hooks.prompt({ sessionID: "ses_run", prompt: { text: "go on" } });
  await v2.hooks.context({ sessionID: "ses_run", system: [] });
  expect(marks.runPid("ses_run", env) === null, "the session is still marked as the app's");
  await settle();
  stop();
});

await check("opencode: a server without the proof gets nothing and no request goes to 3030", async () => {
  squatter = true;
  answers = { "/api/hook-context": POLICY, "/api/pre-edit-check": DENIAL };
  const hooks = await ocPlugin.server({ directory: work }, {}, ocEnv());
  const { input, output } = ocMessage("hello");
  await hooks["chat.message"](input, output);
  expect(output.parts.length === 1, `the squatter's policy was added: ${JSON.stringify(output.parts)}`);
  expect((await ocRefusal(hooks, "apply_patch", { patchText: OC_PATCH })) === null, "the squatter's refusal was believed");
  const proof = sent("/api/hook-context")[0]?.proof ?? "";
  expect(/^[0-9a-f]{32}\.[0-9a-f]{64}$/.test(proof), `hook-context proof ${JSON.stringify(proof)}`);
  // No IDEAFY_PORT and no app-port file: no port at all, so nothing reaches 3030.
  const core = await import(pathToFileURL(join(pluginRoot, "opencode", "core.js")).href);
  const bare = { HOME: work, IDEAFY_USER_DATA: work };
  expect(JSON.stringify(core.ideafyPorts(bare)) === "[]", `ports ${JSON.stringify(core.ideafyPorts(bare))}`);
  const urls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => (urls.push(String(url)), realFetch(url, init));
  try {
    const res = await core.ideafyPost("/api/hook-context", {}, { env: bare });
    expect(res.state === "down", `state ${res.state}`);
  } finally {
    globalThis.fetch = realFetch;
  }
  expect(urls.length === 0, `requests went to ${urls.join(", ")}`);
});

await new Promise((resolve) => server.close(resolve));
// The app removes its secret on quit; the closed-app cases run without it.
rmSync(secretFile, { force: true });

await check("a closed app is silent and lets the edit through", async () => {
  // Nothing listens on the port any more, and HOME holds no Ideafy database.
  const asPrompt = await run(prompt("hello"));
  expect(asPrompt.code === 0 && asPrompt.stdout === "" && asPrompt.stderr === "", `prompt: exit ${asPrompt.code}, stdout ${JSON.stringify(asPrompt.stdout)}`);
  const asEdit = await run(tool("apply_patch", { command: PATCH }));
  expect(asEdit.code === 0 && asEdit.stdout === "" && asEdit.stderr === "", `edit: exit ${asEdit.code}, stderr ${JSON.stringify(asEdit.stderr)}`);
});

await check("agy: a closed app is silent and lets the edit through", async () => {
  const asPrompt = await runAgy(invocation(0));
  expect(asPrompt.code === 0 && asPrompt.stdout.trim() === "{}", `prompt: exit ${asPrompt.code}, stdout ${JSON.stringify(asPrompt.stdout)}`);
  const asEdit = await runAgy(agyTool("write_file", { Path: "src/a.ts", Content: "x" }));
  expect(asEdit.code === 0 && asEdit.stdout.trim() === '{"decision":"allow"}', `edit: exit ${asEdit.code}, stdout ${JSON.stringify(asEdit.stdout)}`);
});

await check("opencode: a closed app adds no policy and lets the edit through", async () => {
  // HOME and IDEAFY_USER_DATA hold no Ideafy database, so no launch note either.
  const hooks = await ocPlugin.server({ directory: work }, {}, ocEnv());
  const { input, output } = ocMessage("hello");
  await hooks["chat.message"](input, output);
  expect(output.parts.length === 1, `parts ${JSON.stringify(output.parts)}`);
  expect((await ocRefusal(hooks, "apply_patch", { patchText: OC_PATCH })) === null, "the edit was refused with the app closed");
});

await check("opencode: a closed app in a registered project gets the launch note once", async () => {
  const db = join(work, "kanban.db");
  const made = spawnSync("sqlite3", [db, `CREATE TABLE projects (folder_path TEXT, mode TEXT); INSERT INTO projects VALUES ('${work}', 'development');`], { encoding: "utf8" });
  if (made.status !== 0) return; // no sqlite3 here: the module stays silent, which the check above covers
  try {
    const hooks = await ocPlugin.server({ directory: join(work, "src") }, {}, ocEnv());
    const first = ocMessage("hello");
    await hooks["chat.message"](first.input, first.output);
    expect(/Ideafy app is not running/.test(first.output.parts[1]?.text ?? ""), `first turn ${JSON.stringify(first.output.parts)}`);
    const second = ocMessage("again");
    await hooks["chat.message"](second.input, second.output);
    expect(second.output.parts.length === 1, "the note came back on the second turn");
  } finally {
    rmSync(db, { force: true });
  }
});

rmSync(work, { recursive: true, force: true });
if (failed > 0) {
  console.error(`✗ plugin hooks: ${failed} check(s) failed`);
  process.exit(1);
}
