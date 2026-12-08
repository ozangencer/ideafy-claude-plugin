// The CLIs this plugin is published for. One file per target, one line here.
//
// A target says where its manifests go and what they contain, how its MCP
// config starts the shared launcher, where its hook file lives, which raw URLs
// prove a release landed, and what the user runs to update. The bundle
// (mcp/index.js, mcp/launch.sh), the skills and the hook scripts are shared:
// no target copies them.
//
// Read by scripts/build-manifests.mjs, scripts/verify-bundle.mjs and the
// maintainer's release skill. Adding a CLI is a new file and a line below.

import claude from "./claude.mjs";
import codex from "./codex.mjs";
import antigravity from "./antigravity.mjs";
import opencode from "./opencode.mjs";

export const targets = [claude, codex, antigravity, opencode];

/** `{ "a": 1 }` as every manifest in this repo is written. */
export const json = (value) => JSON.stringify(value, null, 2) + "\n";

export const rawUrl = (meta, path) =>
  `https://raw.githubusercontent.com/${meta.repository}/main/${path}`;
