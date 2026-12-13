#!/usr/bin/env node
// UI token ratchet.
//
// `src/index.css` defines a real token set (--color-bg, --color-amber, …) but
// TSX inlines raw hex instead: 160 occurrences across 23 files. That makes a
// theme change a mass edit and lets near-duplicates drift (#0b0c12 vs #0b0c13
// are indistinguishable and different).
//
// Rewriting all 160 at once is a risky, unreviewable diff. So: freeze the
// number. This fails if anyone adds a raw hex to a .tsx file, and reports the
// exact file so the fix (use a token, or add one) is obvious. The baseline only
// ever goes down.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(root, "src");

// Current count on 2026-12-10. Lower this as files are converted; never raise it.
const BASELINE = 67;

const HEX = /#[0-9a-fA-F]{6}\b/g;

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (name.endsWith(".tsx")) out.push(p);
  }
  return out;
}

const files = walk(SRC);
const perFile = new Map();
let total = 0;

for (const file of files) {
  const n = (readFileSync(file, "utf8").match(HEX) ?? []).length;
  if (n > 0) {
    perFile.set(relative(root, file), n);
    total += n;
  }
}

const ranked = [...perFile].sort((a, b) => b[1] - a[1]);

console.log(`raw hex in .tsx: ${total} across ${perFile.size} files (baseline ${BASELINE})`);

if (total > BASELINE) {
  console.error(`\nUI token ratchet: ${total - BASELINE} new hardcoded colour(s) added.`);
  console.error("Use a Tailwind token (bg-panel, text-muted, border-line, …) or add one to");
  console.error("@theme in src/index.css, then reference it.\n");
  for (const [file, n] of ranked.slice(0, 10)) console.error(`  ${String(n).padStart(3)}  ${file}`);
  process.exit(1);
}

if (total < BASELINE) {
  console.log(`\n${BASELINE - total} fewer than baseline — lower BASELINE in scripts/check-ui-tokens.mjs to lock the win in.`);
}
