#!/usr/bin/env node
// Writes every target's manifests from plugin.meta.json and targets/.
//
//   node scripts/build-manifests.mjs                  write the files
//   node scripts/build-manifests.mjs --check          exit 1 if a file on disk differs
//   node scripts/build-manifests.mjs --version X.Y.Z  set the version, then write
//   node scripts/build-manifests.mjs --targets        print the targets as JSON
//
// The version is written in one place: plugin.meta.json. No manifest is edited
// by hand; `--check` is what the release gate runs.
//
// Maintainer tooling: lives outside plugins/ideafy/, which is what users get.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { json, targets } from "../targets/index.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const metaPath = join(repoRoot, "plugin.meta.json");
const args = process.argv.slice(2);
const check = args.includes("--check");

const meta = JSON.parse(readFileSync(metaPath, "utf8"));

const versionAt = args.indexOf("--version");
if (versionAt >= 0) {
  const version = args[versionAt + 1];
  if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version ?? "")) {
    console.error("Usage: build-manifests.mjs --version X.Y.Z");
    process.exit(2);
  }
  if (check) {
    console.error("--version writes; it cannot be combined with --check.");
    process.exit(2);
  }
  console.log(`plugin.meta.json: ${meta.version} → ${version}`);
  meta.version = version;
  writeFileSync(metaPath, json(meta));
}

if (args.includes("--targets")) {
  console.log(
    JSON.stringify(
      {
        version: meta.version,
        targets: targets.map((target) => ({
          id: target.id,
          label: target.label,
          pluginDir: target.pluginDir,
          files: target.files(meta).map((file) => file.path),
          mcp: target.mcp.file,
          hooks: target.hooks.file,
          published: target.published(meta),
          update: target.update,
        })),
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

let drift = 0;
const owner = new Map();
for (const target of targets) {
  const stale = [];
  const files = target.files(meta);
  for (const file of files) {
    if (owner.has(file.path)) {
      console.error(`✗ ${file.path} is written by both ${owner.get(file.path)} and ${target.id}`);
      process.exit(1);
    }
    owner.set(file.path, target.id);
    const abs = join(repoRoot, file.path);
    const current = existsSync(abs) ? readFileSync(abs, "utf8") : null;
    if (current === file.content) continue;
    stale.push(`${file.path}${current === null ? " (missing)" : ""}`);
    if (!check) {
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, file.content);
    }
  }
  if (stale.length === 0) {
    console.log(`✓ ${target.label}: ${files.length} files at ${meta.version}`);
  } else if (check) {
    drift += stale.length;
    console.log(`✗ ${target.label}: differs from the build — ${stale.join(", ")}`);
  } else {
    console.log(`✓ ${target.label}: wrote ${stale.join(", ")}`);
  }
}

if (drift > 0) {
  console.error("Run `node scripts/build-manifests.mjs` and commit the result.");
  process.exit(1);
}
