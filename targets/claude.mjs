// Claude Code. The three files below are what every installed copy already
// reads; they must come out byte for byte as before (build-manifests --check).

import { json, rawUrl } from "./index.mjs";

const PLUGIN_DIR = "plugins/ideafy";
const MARKETPLACE = ".claude-plugin/marketplace.json";
const MANIFEST = `${PLUGIN_DIR}/.claude-plugin/plugin.json`;
const MCP = `${PLUGIN_DIR}/.mcp.json`;
const ROOT = "${CLAUDE_PLUGIN_ROOT}";

export default {
  id: "claude",
  label: "Claude Code",
  pluginDir: PLUGIN_DIR,

  files: (meta) => [
    {
      path: MARKETPLACE,
      content: json({
        $schema: "https://anthropic.com/claude-code/marketplace.schema.json",
        name: meta.name,
        // The marketplace's own version, not the plugin's. Never bumped.
        version: "1.0.0",
        description:
          "Ideafy kanban integration for Claude Code — MCP tools, phase-aware workflow hooks, and supporting skills.",
        owner: meta.author,
        plugins: [
          {
            name: meta.name,
            description:
              "MCP tools, UserPromptSubmit + PreToolUse hooks, and workflow skills for the Ideafy kanban app.",
            source: `./${PLUGIN_DIR}`,
            category: meta.category,
            version: meta.version,
          },
        ],
      }),
    },
    {
      path: MANIFEST,
      content: json({
        name: meta.name,
        version: meta.version,
        description:
          "Ideafy integration for Claude Code: kanban card tracking, phase-aware workflow hooks, and Ideafy MCP tools.",
        author: meta.author,
        keywords: meta.keywords,
      }),
    },
    {
      path: MCP,
      content: json({
        mcpServers: { [meta.name]: { command: "sh", args: [`${ROOT}/mcp/launch.sh`] } },
      }),
    },
  ],

  mcp: {
    file: MCP,
    /** How Claude Code starts the server from an installed copy. */
    launch: (server, pluginRoot) => ({
      command: server.command,
      args: server.args.map((arg) => arg.replaceAll(ROOT, pluginRoot)),
      cwd: undefined,
    }),
  },

  // Maintained by hand: the four hooks and their scripts.
  hooks: { file: `${PLUGIN_DIR}/hooks/hooks.json`, generated: false },

  published: (meta) => [
    { url: rawUrl(meta, MARKETPLACE), expect: `"version": "${meta.version}"` },
    { url: rawUrl(meta, MANIFEST), expect: `"version": "${meta.version}"` },
  ],

  update: {
    command: "claude plugin update ideafy@ideafy",
    hint: "or Claude Code → plugin settings → Update; then /mcp in a new session shows ideafy connected",
  },
};
