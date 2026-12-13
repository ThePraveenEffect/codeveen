#!/usr/bin/env node
// Drift guards. Two invariants that silently rot in a Tauri app:
//
//   1. Every command listed in src-tauri/build.rs must be registered in
//      tauri::generate_handler!, and vice versa. A build.rs entry that is
//      not registered compiles but never runs; a registered command that
//      is not in build.rs is missing from the app manifest.
//
//   2. package.json, src-tauri/tauri.conf.json and src-tauri/Cargo.toml
//      must all report the same version. Three sources of truth is a bug
//      waiting to ship with the wrong version number.
//
//   3. No editor-backup files (*.bak-*) may live under src/ or src-tauri/.
//      They are not compiled, so they rot silently, and one `mv` puts an old
//      file back over a live one. Archived copies belong in
//      .archive-bak-YYYY-MM-DD/, which this check ignores.
//
// Runs in ~10ms with no dependencies. Exit code 1 on drift, with the
// exact names that disagree so the fix is obvious.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(root, p), "utf8");

const problems = [];

/** Pull the array literal out of a marker + bracket pair. */
function sliceBlock(src, startMarker, open = "[", close = "]") {
  const at = src.indexOf(startMarker);
  if (at === -1) throw new Error(`marker not found: ${startMarker}`);
  const from = src.indexOf(open, at);
  if (from === -1) throw new Error(`open bracket not found after ${startMarker}`);
  // Balance brackets so nested arrays/generics don't cut the block short.
  let depth = 0;
  for (let i = from; i < src.length; i++) {
    if (src[i] === open) depth++;
    else if (src[i] === close) {
      depth--;
      if (depth === 0) return src.slice(from + 1, i);
    }
  }
  throw new Error(`unbalanced ${open}${close} after ${startMarker}`);
}

/** Last path segment of `a::b::name,` — tolerant of trailing commas. */
function lastSegment(path) {
  return path.split("::").pop().trim();
}

// ---- 1. command parity -------------------------------------------------
{
  const buildRs = read("src-tauri/build.rs");
  const libRs = read("src-tauri/src/lib.rs");

  const declared = [
    ...sliceBlock(buildRs, ".commands(&[").matchAll(/"([A-Za-z0-9_]+)"/g),
  ].map((m) => m[1]);

  const handlerBlock = sliceBlock(libRs, "generate_handler![");
  const registered = [
    ...handlerBlock.matchAll(/([A-Za-z0-9_]+(?:::[A-Za-z0-9_]+)*)\s*(?:,|$)/gm),
  ]
    .map((m) => lastSegment(m[1]))
    .filter((n) => n && n !== "tauri" && n !== "generate_handler");

  const dup = (names) => {
    const seen = new Map();
    for (const n of names) seen.set(n, (seen.get(n) ?? 0) + 1);
    return [...seen].filter(([, c]) => c > 1).map(([n]) => n);
  };

  for (const n of dup(declared)) problems.push(`build.rs lists "${n}" more than once`);
  for (const n of dup(registered)) problems.push(`generate_handler lists "${n}" more than once`);

  const dSet = new Set(declared);
  const rSet = new Set(registered);

  for (const n of dSet) {
    if (!rSet.has(n)) problems.push(`"${n}" is declared in build.rs but not registered in generate_handler!`);
  }
  for (const n of rSet) {
    if (!dSet.has(n)) problems.push(`"${n}" is registered in generate_handler! but missing from build.rs`);
  }

  console.log(`commands: ${declared.length} declared, ${registered.length} registered`);
}

// ---- 2. version parity -------------------------------------------------
{
  const pkg = JSON.parse(read("package.json")).version;
  const conf = JSON.parse(read("src-tauri/tauri.conf.json")).version;
  const cargo = read("src-tauri/Cargo.toml").match(/^version\s*=\s*"([^"]+)"/m)?.[1];

  const report = { "package.json": pkg, "tauri.conf.json": conf, "Cargo.toml": cargo };
  const distinct = new Set(Object.values(report).filter(Boolean));
  if (distinct.size > 1) {
    problems.push(
      `version mismatch — ${Object.entries(report)
        .map(([f, v]) => `${f}=${v ?? "?"}`)
        .join(", ")}`,
    );
  } else {
    console.log(`version: ${pkg} (all three agree)`);
  }
}

// ---- 3. no backup files inside the source tree -------------------------
{
  const SKIP = new Set(["node_modules", "target", "dist", ".archive-bak-2026-12-11", ".git"]);
  const strays = [];
  const walk = (rel) => {
    for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIP.has(entry.name)) walk(`${rel}/${entry.name}`);
      } else if (/\.bak[-.]|\.bak$/.test(entry.name)) {
        strays.push(`${rel}/${entry.name}`);
      }
    }
  };
  walk("src");
  walk("src-tauri");
  for (const f of readdirSync(root, { withFileTypes: true })) {
    if (f.isFile() && /\.bak[-.]|\.bak$/.test(f.name)) strays.push(f.name);
  }

  for (const s of strays) {
    problems.push(`${s} is a stale backup — move it to .archive-bak-2026-12-11/`);
  }
  console.log(`stale backups: ${strays.length}`);
}

// ---- result ------------------------------------------------------------
if (problems.length) {
  console.error("\ndrift detected:");
  for (const p of problems) console.error(`  ✗ ${p}`);
  console.error("\nfix the files above, then re-run: npm run check:drift");
  process.exit(1);
}
console.log("no drift");
