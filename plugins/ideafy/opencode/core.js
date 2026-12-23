// The transport both OpenCode entry points share: which port the Ideafy app
// listens on, how a request goes out, and how OpenCode's input becomes the
// snake_case event the app's hook routes already read from Claude and Codex.
//
// No card rule lives here. The policy text, the edit check's verdict and what a
// session event means all come from the server (/api/hook-context,
// /api/pre-edit-check, /api/session-activity); this file only carries them.
//
// Only node:* modules and fetch: the same file runs in OpenCode's Bun and in
// Node, where scripts/verify-hooks.mjs drives it.
//
// Every failure stays open: app closed, slow or erroring means no policy and
// the edit goes ahead. The one exception is a short "launch Ideafy" note, only
// in a folder that is a registered project and not a Work project.

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const PROVIDER = "opencode";
/** Milliseconds: a policy or an edit check; a background report. */
const REQUEST_MS = 3000;
const REPORT_MS = 1000;

/** OpenCode's file tools, as the app's edit check names them. */
const FILE_TOOLS = { write: "Write", edit: "Edit", apply_patch: "apply_patch", patch: "apply_patch" };

/** OpenCode's events, as the app's hook routes name them. Others are dropped. */
const SESSION_EVENTS = {
  "session.created": "SessionStart",
  "session.idle": "Stop",
  "permission.asked": "PermissionRequest",
  "permission.replied": "PermissionReplied",
  "question.asked": "PermissionRequest",
  "question.replied": "PermissionReplied",
  "question.rejected": "PermissionReplied",
  "session.status": "session.status",
  "file.edited": "file.edited",
  // OpenCode 2: a turn's three ends, and a question as a form.
  "session.execution.succeeded": "Stop",
  "session.execution.failed": "Stop",
  "session.execution.interrupted": "Stop",
  "form.created": "PermissionRequest",
  "form.replied": "PermissionReplied",
  "form.cancelled": "PermissionReplied",
};

/** What the V2 entry point asks OpenCode's event stream for. */
export const V2_EVENT_TYPES = [
  "permission.asked",
  "permission.replied",
  "form.created",
  "form.replied",
  "form.cancelled",
  "session.step.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.deleted",
];

export const APP_CLOSED_NOTE =
  "The Ideafy app is not running, so card tracking and the edit check are off for this session. This folder is an Ideafy project: ask the user once whether to launch Ideafy (open -b com.ozangencer.ideafy). Do not ask again on later turns.";

const dataDir = (env) => env.IDEAFY_USER_DATA || join(homedir(), "Library", "Application Support", "ideafy");

/** A run's mark is of no use once OpenCode has long forgotten the turn. */
const RUN_MARK_DAYS = 30;
const runMarks = (env) => join(dataDir(env), "opencode-runs");
const runMark = (sessionId, env) => (/^[A-Za-z0-9_-]+$/.test(sessionId || "") ? join(runMarks(env), sessionId) : null);

/**
 * Marks a session as a run the app started, with the process that works on it.
 * OpenCode's sessions sit in one database, and a background service that starts
 * takes up every turn it finds unfinished there, a live run of the app or one
 * it stopped included. The mark is how that service knows to leave it alone.
 */
export function markRun(sessionId, env = process.env, pid = process.pid) {
  const file = runMark(sessionId, env);
  if (!file) return;
  try {
    const dir = runMarks(env);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const old = Date.now() - RUN_MARK_DAYS * 24 * 60 * 60 * 1000;
    for (const name of readdirSync(dir)) if (statSync(join(dir, name)).mtimeMs < old) rmSync(join(dir, name), { force: true });
    writeFileSync(file, String(pid), { mode: 0o600 });
  } catch {
    /* unmarked: OpenCode behaves as it does on its own */
  }
}

/** The process id in a run's mark; null for a session the app did not start. */
export function runPid(sessionId, env = process.env) {
  const file = runMark(sessionId, env);
  try {
    return file ? Number(readFileSync(file, "utf8")) || 0 : null;
  } catch {
    return null;
  }
}

/** The user went on with a run's session themselves: it is theirs now. */
export function unmarkRun(sessionId, env = process.env) {
  const file = runMark(sessionId, env);
  if (file) rmSync(file, { force: true });
}

/**
 * IDEAFY_PORT alone when set; else the port in <userData>/app-port. No 3030
 * fallback: whatever else listens there is not Ideafy (ideafy-port.sh).
 */
export function ideafyPorts(env = process.env) {
  if (env.IDEAFY_PORT) return [env.IDEAFY_PORT];
  try {
    const filePort = readFileSync(join(dataDir(env), "app-port"), "utf8").split("\n")[0].replace(/\D/g, "");
    return filePort ? [filePort] : [];
  } catch {
    return [];
  }
}

/** This launch's secret from <userData>/api-secret; "" when the app is closed. */
export function ideafySecret(env = process.env) {
  try {
    return readFileSync(join(dataDir(env), "api-secret"), "utf8").split("\n")[0].replace(/\r/g, "");
  } catch {
    return "";
  }
}

/** sha256 hex of `secret \n label \n nonce`, as the app's hookTag and ideafy_tag compute it. */
export function ideafyTag(secret, label, nonce) {
  return createHash("sha256").update(`${secret}\n${label}\n${nonce}`).digest("hex");
}

/**
 * POSTs `body` as JSON to the app with a proof of this launch's secret, and
 * believes the answer only when the app proves the secret back. The secret
 * itself never leaves this process: the request carries a fresh nonce and
 * ideafyTag(secret, "hook", nonce); the app answers with
 * ideafyTag(secret, "server", nonce) in x-ideafy-server-proof.
 * Resolves { state: "ok", text } | { state: "down" } (app closed, no port
 * answered, or the answer did not prove the secret) | { state: "slow" } (a
 * server took the request but ran out of time: the port loop stops there,
 * like ideafy_post).
 */
export async function ideafyPost(path, body, { env = process.env, timeoutMs = REQUEST_MS } = {}) {
  const secret = ideafySecret(env);
  if (!secret) return { state: "down" };
  for (const port of ideafyPorts(env)) {
    const nonce = randomBytes(16).toString("hex");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-ideafy-hook-proof": `${nonce}.${ideafyTag(secret, "hook", nonce)}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      // An answer without the server proof is not Ideafy: its body is dropped.
      const proven = res.headers.get("x-ideafy-server-proof") === ideafyTag(secret, "server", nonce);
      if (res.ok && proven) return { state: "ok", text: res.status === 204 ? "" : text };
    } catch (error) {
      if (error?.name === "AbortError") return { state: "slow" };
    } finally {
      clearTimeout(timer);
    }
  }
  return { state: "down" };
}

/** A string or the JSON field the server wraps it in; empty when neither. */
function unwrap(text, keys) {
  const trimmed = (text || "").trim();
  if (!trimmed) return "";
  if (!trimmed.startsWith("{")) return trimmed;
  try {
    const parsed = JSON.parse(trimmed);
    for (const scope of [parsed.hookSpecificOutput, parsed]) {
      for (const key of keys) {
        if (scope && typeof scope[key] === "string" && scope[key].trim()) return scope[key].trim();
      }
    }
    return "";
  } catch {
    return trimmed;
  }
}
export const readPolicy = (text) => unwrap(text, ["additionalContext"]);
export const readDenial = (text) => unwrap(text, ["permissionDecisionReason", "reason"]);

/**
 * Is `cwd` a registered project (or inside one) that is not a Work project?
 * Any doubt (no sqlite3, no database) is a no, so the note stays out.
 */
export function trackedAndNotWork(cwd, env = process.env) {
  const db = join(dataDir(env), "kanban.db");
  if (!existsSync(db)) return false;
  const dir = String(cwd).replaceAll("'", "''");
  const sql = `SELECT 'mode=' || COALESCE(mode, '') FROM projects WHERE folder_path = '${dir}' OR substr('${dir}', 1, length(folder_path) + 1) = folder_path || '/' ORDER BY length(folder_path) DESC LIMIT 1;`;
  try {
    const out = spawnSync("sqlite3", [db, sql], { encoding: "utf8", timeout: REPORT_MS });
    if (out.status !== 0) return false;
    const mode = out.stdout.trim();
    return mode !== "" && mode !== "mode=work";
  } catch {
    return false;
  }
}

/** OpenCode's tool call as the app's PreToolUse event; null for a tool the edit check does not read. */
export function toolInput(tool, args = {}) {
  const name = FILE_TOOLS[tool];
  if (!name) return null;
  if (name === "apply_patch") return { tool_name: name, tool_input: { patch: String(args.patchText ?? args.patch ?? "") } };
  // `path` is OpenCode 2's name for it, often relative to the session's folder.
  const input = { ...args, file_path: args.filePath ?? args.file_path ?? args.path };
  delete input.filePath;
  return { tool_name: name, tool_input: input };
}

/** OpenCode's event as { hook_event_name, session_id, ... }; null when the app does not listen to it. */
export function sessionEvent(event) {
  const name = SESSION_EVENTS[event?.type];
  if (!name) return null;
  const props = event.properties ?? {};
  const sessionId = props.sessionID ?? props.info?.id ?? "";
  const extra = {};
  if (event.type === "file.edited" && props.file) extra.file_path = props.file;
  if (event.type === "session.status" && props.status) extra.status = props.status;
  return { hook_event_name: name, session_id: sessionId, ...extra };
}

/**
 * One OpenCode process's link to the app. `directory` is the session's folder
 * (OpenCode hands it to the plugin), `env` the process environment.
 * The entry points call:
 *   prompt(sessionId, text, agent) → the policy text to add, or ""
 *   beforeTool(sessionId, tool, args) → throws Error(reason) when refused
 *   agent(sessionId, agent)       → the agent a turn runs on, once known
 *   event(event)                  → reports a session event, never throws
 * `pid` is the process whose end means the session closed; null when it is a
 * server other sessions share.
 */
export function createIdeafy({ directory, env = process.env, pid = process.pid } = {}) {
  const cwd = directory || process.cwd();
  const appRun = env.IDEAFY_APP_RUN === "1";
  const card = String(env.IDEAFY_CARD_ID || "").replace(/[^A-Za-z0-9_-]/g, "");
  const activityQuery = `provider=${PROVIDER}&card=${card}${pid ? `&pid=${pid}` : ""}`;
  let noteGiven = false;
  /** Each session's last agent: plan → another one is the user approving a plan. */
  const lastAgent = new Map();

  const base = (sessionId, hookEvent) => ({ session_id: sessionId || "", cwd, hook_event_name: hookEvent });

  /** Fire and forget, one second at most: never delays a turn or a tool. */
  const report = (payload) => {
    if (appRun || !payload.session_id) return;
    ideafyPost(`/api/session-activity?${activityQuery}`, payload, { env, timeoutMs: REPORT_MS }).catch(() => {});
  };

  return {
    async prompt(sessionId, text, agent) {
      if (appRun) return "";
      const approved = lastAgent.get(sessionId) === "plan" && !!agent && agent !== "plan";
      if (agent) lastAgent.set(sessionId, agent);
      const payload = { ...base(sessionId, "UserPromptSubmit"), prompt: text ?? "", ...(approved ? { plan_approved: true } : {}) };
      let policy = "";
      try {
        const res = await ideafyPost(`/api/hook-context?provider=${PROVIDER}&card_hint=${card}`, payload, { env });
        if (res.state === "ok") policy = readPolicy(res.text);
        // Only a closed app gets the note; a slow one says nothing.
        else if (res.state === "down" && !noteGiven && trackedAndNotWork(cwd, env)) {
          noteGiven = true;
          policy = APP_CLOSED_NOTE;
        }
      } catch {
        policy = "";
      }
      // After the policy, so the server sees the session's first turn there first.
      report(payload);
      return policy;
    },

    async beforeTool(sessionId, tool, args) {
      const mapped = toolInput(tool, args);
      const payload = { ...base(sessionId, "PreToolUse"), ...(mapped ?? { tool_name: tool, tool_input: args ?? {} }) };
      report(payload);
      if (!mapped) return;
      let denial = "";
      try {
        const res = await ideafyPost(`/api/pre-edit-check?provider=${PROVIDER}&folderCheck=1&appRun=${appRun ? 1 : 0}`, payload, { env });
        if (res.state === "ok") denial = readDenial(res.text);
      } catch {
        denial = "";
      }
      if (denial) throw new Error(denial);
    },

    agent(sessionId, agent) {
      if (agent) lastAgent.set(sessionId, agent);
    },

    event(event) {
      const mapped = sessionEvent(event);
      if (mapped) report({ ...mapped, cwd });
    },
  };
}
