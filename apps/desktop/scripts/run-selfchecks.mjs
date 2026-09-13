#!/usr/bin/env node
// run-selfchecks: some selfchecks use `registerHooks` from 'node:module' with
// `data:`-URL stubs; under `node --import tsx` those stubs are misresolved
// (ENOENT data:text/javascript,...). Their documented invocation is plain
// `node <file>`, so on first-attempt failure we retry once with plain `node`
// and use the retry's result. Do not "simplify" away the retry. Per-file
// timeout (180s) is a hang-guard, not a correctness knob.

import { readdirSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TIMEOUT_MS = 180_000;
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const srcRoot = join(repoRoot, 'apps/desktop/src');
const scriptsDir = join(repoRoot, 'apps/desktop/scripts');
const sharedSrcRoot = join(repoRoot, 'packages/shared/src');

function walk(dir, out) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === 'out' || e.name.startsWith('dist')) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile() && e.name.endsWith('.selfcheck.mjs')) out.push(p);
  }
}

const files = [];
walk(srcRoot, files);
walk(sharedSrcRoot, files);
if (existsSync(scriptsDir)) {
  for (const e of readdirSync(scriptsDir, { withFileTypes: true })) {
    if (e.isFile() && e.name.endsWith('.selfcheck.mjs')) files.push(join(scriptsDir, e.name));
  }
}
files.sort();

function run(cmd, args, file) {
  const r = spawnSync(cmd, args, { timeout: TIMEOUT_MS, encoding: 'utf8', cwd: repoRoot });
  const timedOut = r.error && r.error.code === 'ETIMEDOUT';
  const code = timedOut ? 124 : (r.status ?? 1);
  const out = (r.stdout || '') + (r.stderr || '') + (timedOut ? '\nTIMEOUT after 180s' : '') + (r.error && !timedOut ? '\n' + r.error.message : '');
  return { code, out };
}

let passed = 0, failed = 0;
const failures = [];

for (const f of files) {
  const rel = f.replace(repoRoot + '/', '').replaceAll('\\', '/') || f;
  let res = run('node', ['--import', 'tsx', f], f);
  let usedRetry = false;
  if (res.code !== 0) {
    const retry = run('node', [f], f);
    usedRetry = true;
    res = retry;
  }
  const ok = res.code === 0;
  const firstErr = res.out.split('\n').find(l => l.trim()) || '(no output)';
  if (ok) {
    passed++;
    console.log(`PASS ${rel}${usedRetry ? ' (retry: plain node)' : ''}`);
  } else {
    failed++;
    const tag = usedRetry ? 'FAIL (both --import tsx and plain node failed)' : 'FAIL';
    console.log(`${tag} ${rel}: ${firstErr.trim()}`);
    failures.push({ rel, line: firstErr.trim() });
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failures.length) {
  for (const { rel, line } of failures) console.log(`  ${rel}: ${line}`);
  process.exit(1);
}
