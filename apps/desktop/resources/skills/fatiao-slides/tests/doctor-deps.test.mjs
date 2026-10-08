#!/usr/bin/env node
/**
 * doctor-deps.test.mjs — checkWorkspace E_DEPS_MISSING scope regression.
 *
 * Positive: fixture workspace with node_modules/@open-slide/core/package.json
 * present reports the E_DEPS_MISSING check ok === true.
 * Negative control: remove that file, same check reports ok === false.
 *
 * Pure Node, zero third-party dependencies.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkWorkspace, CODES } from '../scripts/doctor.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
let failed = 0;

function check(name, cond, detail) {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${!cond && detail ? ` — ${detail}` : ''}`);
  if (!cond) failed++;
}

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'slides-doctor-deps-'));
  writeFileSync(join(root, 'open-slide.config.ts'), 'export default {}\n', 'utf8');
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'fixture', dependencies: { '@open-slide/core': '^1.0.0' } }),
    'utf8',
  );
  mkdirSync(join(root, 'slides'), { recursive: true });
  mkdirSync(join(root, 'node_modules', '@open-slide', 'core'), { recursive: true });
  writeFileSync(
    join(root, 'node_modules', '@open-slide', 'core', 'package.json'),
    JSON.stringify({ name: '@open-slide/core', version: '1.0.0' }),
    'utf8',
  );
  return root;
}

function depsCheck(report) {
  return report.checks.find((c) => c.id === CODES.E_DEPS_MISSING);
}

const root = makeFixture();
try {
  const good = checkWorkspace(root);
  const goodCheck = depsCheck(good);
  check('deps present: E_DEPS_MISSING check exists', Boolean(goodCheck));
  check('deps present: E_DEPS_MISSING ok === true', goodCheck?.ok === true, JSON.stringify(goodCheck));

  rmSync(join(root, 'node_modules', '@open-slide', 'core', 'package.json'), { force: true });
  const bad = checkWorkspace(root);
  const badCheck = depsCheck(bad);
  check('deps removed: E_DEPS_MISSING ok === false (negative control)', badCheck?.ok === false, JSON.stringify(badCheck));

  // CLI parity: same fixture state must exit 1 with the missing detail on stdout.
  const r = spawnSync(process.execPath, [join(HERE, '..', 'scripts', 'doctor.mjs'), '--root', root], {
    encoding: 'utf8',
  });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  check('cli: exit 1 when deps missing', r.status === 1, `exit=${r.status}`);
  check(
    'cli: detail names the @open-slide/core path',
    out.includes('node_modules/@open-slide/core/package.json missing'),
    out.slice(-300),
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(`doctor-deps.test: ${failed === 0 ? 'all' : 'SOME FAILED'}`);
process.exit(failed ? 1 : 0);
