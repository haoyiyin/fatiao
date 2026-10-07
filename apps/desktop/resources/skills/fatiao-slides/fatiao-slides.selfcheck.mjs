#!/usr/bin/env node
// fatiao-slides skill selfcheck.
//
// This skill ships only Node scripts (scripts/*.mjs) plus Node-only tests
// (tests/*.mjs). Nothing ran them: the walk in
// apps/desktop/scripts/run-selfchecks.mjs only collects `*.selfcheck.mjs`
// files, so a directory with no such entry was invisible to CI and the suite
// could rot green. Living here as `fatiao-slides.selfcheck.mjs` makes the runner
// pick it up like any other pack.
//
// It simply collects every tests/*.mjs (sorted), runs each with the current
// node (process.execPath — never a hardcoded machine path), prints
// `PASS/FAIL <file> (exit N)` and fails the whole wrapper if any target is
// non-zero. Zero third-party dependencies.

import { spawnSync } from 'node:child_process';
import { readdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const testsDir = join(HERE, 'tests');

if (!existsSync(testsDir)) {
  console.log('SKIP fatiao-slides: no tests/ directory — nothing to run');
  process.exit(0);
}

const targets = readdirSync(testsDir)
  .filter((f) => /\.test\.mjs$/.test(f))
  .sort()
  .map((f) => join(testsDir, f));

if (targets.length === 0) {
  console.log('SKIP fatiao-slides: no tests/*.test.mjs — nothing to run');
  process.exit(0);
}

let failed = 0;
for (const file of targets) {
  const rel = file.slice(HERE.length + 1);
  const r = spawnSync(process.execPath, [file], { encoding: 'utf8', cwd: HERE });
  const code = r.error && r.error.code === 'ENOENT' ? 127 : r.status ?? 1;
  const out = (r.stdout || '') + (r.stderr || '');
  if (code === 0) {
    console.log(`PASS ${rel} (exit 0)`);
  } else {
    failed++;
    const first = out.split('\n').find((line) => line.trim()) || '(no output)';
    console.log(`FAIL ${rel} (exit ${code}): ${first.trim()}`);
    if (out.trim()) {
      for (const line of out.trimEnd().split('\n')) console.log(`    | ${line}`);
    }
  }
}

console.log(`fatiao-slides selfcheck: ${targets.length - failed}/${targets.length} passed`);
process.exit(failed ? 1 : 0);
