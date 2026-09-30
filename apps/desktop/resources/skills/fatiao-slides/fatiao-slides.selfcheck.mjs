#!/usr/bin/env node
// fatiao-slides skill selfcheck.
//
// The skill ships no JavaScript: its gates are Python (scripts/check_consistency.py
// plus eight tests/test_*.py suites). Nothing ran them — the walk in
// apps/desktop/scripts/run-selfchecks.mjs only ever looked at src/, resources/plugins
// and scripts/, so this directory was invisible to CI and the suite could rot green.
// Living here as a *.selfcheck.mjs makes the runner collect it like any other pack.
//
// The interpreter is resolved the way scripts/deck.py resolves it — `python3` first,
// then `python` — never a hardcoded machine path. On a host with neither, the suite is
// SKIPped with the reason printed (a machine that cannot run Python cannot run these
// tests, and failing it would be noise, not signal).
//
// Each target prints `PASS/FAIL <file> (exit N)`; any non-zero exit fails the wrapper.
// test_review.py / test_deckjson.py SKIP (exit 0) when no Chromium is present — that is
// their own documented semantics and is reported here exactly as they returned it.

import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

function resolvePython() {
  for (const name of ['python3', 'python']) {
    const probe = spawnSync(name, ['-c', 'import sys'], { encoding: 'utf8' });
    if (!probe.error) return name;
    if (probe.error.code !== 'ENOENT') return name; // present but unusable — let it report
  }
  return null;
}

const python = resolvePython();
if (!python) {
  console.log('SKIP fatiao-slides: no python3/python on PATH — skill tests not run');
  process.exit(0);
}

const testsDir = join(HERE, 'tests');
const targets = [
  join(HERE, 'scripts', 'check_consistency.py'),
  ...readdirSync(testsDir)
    .filter((f) => /^test_.*\.py$/.test(f))
    .sort()
    .map((f) => join(testsDir, f)),
];

let failed = 0;
for (const file of targets) {
  const rel = file.slice(HERE.length + 1);
  const r = spawnSync(python, [file], { encoding: 'utf8', cwd: HERE });
  const code = r.error && r.error.code === 'ENOENT' ? 127 : r.status ?? 1;
  const out = (r.stdout || '') + (r.stderr || '');
  if (code === 0) {
    console.log(`PASS ${rel} (${python}, exit 0)`);
  } else {
    failed++;
    const first = out.split('\n').find((line) => line.trim()) || '(no output)';
    console.log(`FAIL ${rel} (${python}, exit ${code}): ${first.trim()}`);
  }
}

console.log(`fatiao-slides selfcheck: ${targets.length - failed}/${targets.length} passed`);
process.exit(failed ? 1 : 0);
