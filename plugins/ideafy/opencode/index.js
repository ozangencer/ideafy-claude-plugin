// Ideafy's OpenCode plugin: the Ideafy MCP server, the card policy on every
// user message, the edit check before a file tool runs, and the session's
// activity reported to the app. "OpenCode contract" in the plugin repo's root
// README has what was measured and what was only read from the docs.
//
// One module, two plugin APIs, as OpenCode's docs describe a package that
// serves both:
//   server(input)  V1, the API OpenCode 1.19 runs (measured live)
//   setup(ctx)     V2, the API OpenCode 2 runs (measured on 2.6.7)
// Both are thin: each wires OpenCode's hooks to the same core (core.js), and
// neither holds a card rule. A loader file in OpenCode's plugins folder
// re-exports this module's default; nothing else is exported, because a
// loader that finds no default object calls every exported function.
//
// No signal listener is ever registered: a SIGTERM/SIGINT handler in a plugin
// keeps OpenCode from exiting. The app frees a closed session's card by the
// process id every report carries.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createIdeafy, markRun, runPid, unmarkRun, V2_EVENT_TYPES } from "./core.js";

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST = join(PLUGIN_ROOT, ".opencode-plugin", "plugin.json");
const SKILLS = join(PLUGIN_ROOT, "skills");
const MCP_NAME = "ideafy";
/** How long after the start a first prompt may wait for the board tools (OpenCode 2). */
const TOOLS_WAIT_MS = 10_000;

/**
 * The MCP entry OpenCode starts, from the manifest's one launch line with its
 * relative paths resolved against the installed plugin folder.
 */
export function mcpEntry(manifestPath = MANIFEST, root = PLUGIN_ROOT) {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const server = manifest.mcpServers?.[MCP_NAME];
  if (!server) return null;
  const resolve = (arg) => (arg.startsWith("./") || arg.startsWith("../") ? join(root, arg) : arg);
  return {
    type: "local",
    command: [server.command, ...(server.args ?? []).map((arg) => (isAbsolute(arg) ? arg : resolve(arg)))],
    enabled: true,
  };
}

/** Ideafy's skills, as OpenCode 2's plugin API takes them. */
function skillEntries(root = SKILLS) {
  const entries = [];
  for (const id of readdirSync(root)) {
    try {
      const path = join(root, id, "SKILL.md");
      const [, head, content] = readFileSync(path, "utf8").match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
      const description = head.match(/^description:\s*(.+)$/m)?.[1].trim();
      entries.push({ id, name: id, description, path, content: content.trim() });
    } catch {
      /* not a skill folder */
    }
  }
  return entries;
}

/** An id OpenCode sorts after the message's own parts ("prt_" + time + random). */
let counter = 0;
function partId() {
  const now = BigInt(Date.now()) * 0x1000n + BigInt(++counter % 0x1000);
  const time = now.toString(16).padStart(12, "0").slice(-12);
  const chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  let rand = "";
  for (let i = 0; i < 14; i += 1) rand += chars[Math.floor(Math.random() * chars.length)];
  return `prt_${time}${rand}`;
}

const alive = (pid) => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
};

/** The policy as a synthetic text part on the user's message. */
function policyPart(text, sessionID, messageID) {
  return { id: partId(), sessionID, messageID, type: "text", text, synthetic: true };
}

/** The text the user typed: every non-synthetic text part. */
const promptText = (parts = []) =>
  parts.filter((part) => part?.type === "text" && !part.synthetic).map((part) => part.text).join("\n");

/** V1: OpenCode 1.19's hooks object. */
async function server(input = {}, _options, env = process.env) {
  const ideafy = createIdeafy({ directory: input.directory || input.worktree, env });
  return {
    async config(cfg) {
      const paths = cfg.skills?.paths ?? [];
      if (!paths.includes(SKILLS)) cfg.skills = { ...cfg.skills, paths: [...paths, SKILLS] };
      try {
        const entry = mcpEntry();
        if (!entry) return;
        cfg.mcp = cfg.mcp ?? {};
        cfg.mcp[MCP_NAME] = entry;
      } catch {
        /* no manifest: OpenCode runs without the Ideafy tools */
      }
    },

    async "chat.message"(hookInput, output) {
      const text = await ideafy.prompt(hookInput?.sessionID, promptText(output?.parts), hookInput?.agent);
      if (!text || !Array.isArray(output?.parts)) return;
      const messageID = hookInput.messageID ?? output.message?.id ?? output.parts[0]?.messageID;
      output.parts.push(policyPart(text, hookInput.sessionID, messageID));
    },

    // Throwing stops the call; OpenCode hands the message to the model.
    async "tool.execute.before"(hookInput, output) {
      await ideafy.beforeTool(hookInput?.sessionID, hookInput?.tool, output?.args ?? {});
    },

    async event({ event } = {}) {
      ideafy.event(event);
    },
  };
}

/**
 * V2: OpenCode 2 (measured on 2.6.7). One plugin instance per folder inside a
 * server that may be shared by every terminal, so events are reported only for
 * the sessions whose prompts came through this instance.
 */
async function setup(ctx, env = process.env, argv = process.argv) {
  // The shared background service outlives the terminals it serves and keeps
  // the environment of whoever started it: its marks and its process id say
  // nothing about this session. A private server (`--standalone`) is the
  // session's own, as OpenCode 1's process was.
  const shared = argv.includes("--service");
  const ideafy = createIdeafy({
    directory: ctx.location?.directory,
    env: shared ? { ...env, IDEAFY_APP_RUN: "", IDEAFY_CARD_ID: "" } : env,
    pid: shared ? null : process.pid,
  });
  /** Each session's policy, for the model calls of its current turn. */
  const policies = new Map();
  const mine = new Set();
  /** The app's own sessions this process has marked (see markRun). */
  const marked = new Set();
  const stop = new AbortController();
  // OpenCode asks the model after two seconds whether the server answered or
  // not, and a first turn without the board tools says they do not exist.
  const until = Date.now() + TOOLS_WAIT_MS;
  const toolsReady = async () => {
    try {
      while (Date.now() < until) {
        const answer = await ctx.mcp.list();
        const servers = Array.isArray(answer) ? answer : (answer?.data ?? []);
        if (servers.find((server) => server.name === MCP_NAME)?.status?.status !== "pending") return;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    } catch {
      /* OpenCode's own two seconds apply */
    }
  };

  await ctx.mcp.transform((editor) => {
    try {
      const entry = mcpEntry();
      // codemode: false keeps the tools' own names, ideafy_<tool>.
      if (entry) editor.set(MCP_NAME, { type: entry.type, command: entry.command, codemode: false });
    } catch {
      /* no manifest: OpenCode runs without the Ideafy tools */
    }
  });

  await ctx.skill.transform((editor) => {
    try {
      // A skill of the same name that the user keeps themselves wins.
      for (const skill of skillEntries()) if (!editor.get(skill.id)) editor.add(skill);
    } catch {
      /* no skills folder: the tools and the policy still work */
    }
  });

  // A starting service takes up every turn left unfinished in OpenCode's one
  // database: the app's run that is still at work in its own process, so two
  // agents share a card, and one the user stopped, which comes back to life.
  // Such a turn is held before it asks the model, while the run lives, and
  // ended after: ending it sooner would write an end into the live run too.
  const leaveRunAlone = async (sessionID) => {
    if (!shared || mine.has(sessionID)) return;
    if (runPid(sessionID, env) === null) return;
    while (alive(runPid(sessionID, env)) && !stop.signal.aborted) await new Promise((resolve) => setTimeout(resolve, 1000));
    void Promise.resolve(ctx.session.interrupt?.({ sessionID })).catch(() => {});
    throw new Error("This turn belongs to an Ideafy run and is not continued here.");
  };

  await ctx.session.hook("prompt", async (event) => {
    mine.add(event.sessionID);
    if (shared || env.IDEAFY_APP_RUN !== "1") unmarkRun(event.sessionID, env);
    let agent;
    try {
      agent = (await ctx.session.get({ sessionID: event.sessionID }))?.agent;
    } catch {
      /* unknown agent: no plan approval is read from this turn */
    }
    const [policy] = await Promise.all([ideafy.prompt(event.sessionID, event.prompt?.text, agent), toolsReady()]);
    policies.set(event.sessionID, policy);
  });

  // Into the model's instructions, not the message: the user's own text stays
  // as typed in the terminal.
  await ctx.session.hook("context", async (event) => {
    if (!shared && env.IDEAFY_APP_RUN === "1" && !marked.has(event.sessionID)) {
      marked.add(event.sessionID);
      markRun(event.sessionID, env);
    }
    await leaveRunAlone(event.sessionID);
    const text = policies.get(event.sessionID);
    if (text && Array.isArray(event.system)) event.system.push({ type: "text", text });
  });

  // Throwing stops the call; OpenCode hands the message to the model.
  await ctx.tool.hook("execute.before", (event) => ideafy.beforeTool(event.sessionID, event.tool, event.input ?? {}));

  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({ types: V2_EVENT_TYPES, signal: stop.signal })) {
        const sessionID = event.data?.sessionID ?? event.data?.form?.sessionID;
        if (!mine.has(sessionID)) continue;
        if (event.type === "session.step.started") ideafy.agent(sessionID, event.data.agent);
        else ideafy.event({ type: event.type, properties: { ...event.data, sessionID } });
        if (event.type === "session.deleted") {
          mine.delete(sessionID);
          policies.delete(sessionID);
        }
      }
    } catch {
      /* the stream ended with the plugin */
    }
  })();
  return () => stop.abort();
}

export default { id: "ideafy", server, setup };
