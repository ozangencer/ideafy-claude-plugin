// Ideafy's OpenCode plugin: the Ideafy MCP server, the card policy on every
// user message, the edit check before a file tool runs, and the session's
// activity reported to the app. "OpenCode contract" in the plugin repo's root
// README has what was measured and what was only read from the docs.
//
// One module, two plugin APIs, as OpenCode's docs describe a package that
// serves both:
//   server(input)  V1, the API OpenCode 1.19 runs (measured live)
//   setup(ctx)     V2, the API the docs describe (not released yet; tried only
//                  against a fake ctx)
// Both are thin: each wires OpenCode's hooks to the same core (core.js), and
// neither holds a card rule. A loader file in OpenCode's plugins folder
// re-exports this module's default; nothing else is exported, because a
// loader that finds no default object calls every exported function.
//
// No signal listener is ever registered: a SIGTERM/SIGINT handler in a plugin
// keeps OpenCode from exiting. The app frees a closed session's card by the
// process id every report carries.

import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createIdeafy } from "./core.js";

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST = join(PLUGIN_ROOT, ".opencode-plugin", "plugin.json");
const MCP_NAME = "ideafy";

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
 * V2, as the docs describe it: ctx.session.hook("prompt"),
 * ctx.tool.hook("execute.before"), ctx.mcp.transform, ctx.event.subscribe.
 * Every hook is optional here, so a ctx without one skips that part.
 */
async function setup(ctx = {}, env = process.env) {
  const ideafy = createIdeafy({ directory: ctx.directory || ctx.worktree || ctx.project?.directory, env });

  ctx.mcp?.transform?.((servers = {}) => {
    try {
      const entry = mcpEntry();
      return entry ? { ...servers, [MCP_NAME]: entry } : servers;
    } catch {
      return servers;
    }
  });

  ctx.session?.hook?.("prompt", async (event = {}) => {
    const text = await ideafy.prompt(event.sessionID, event.text ?? promptText(event.parts), event.agent);
    if (!text) return;
    if (Array.isArray(event.parts)) event.parts.push(policyPart(text, event.sessionID, event.messageID));
    else if (Array.isArray(event.context)) event.context.push(text);
    return { context: text };
  });

  ctx.tool?.hook?.("execute.before", async (event = {}) => {
    await ideafy.beforeTool(event.sessionID, event.tool, event.args ?? {});
  });

  ctx.event?.subscribe?.((event) => ideafy.event(event));
}

export default { id: "ideafy", server, setup };
