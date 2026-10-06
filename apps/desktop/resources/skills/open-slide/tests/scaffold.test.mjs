#!/usr/bin/env node
/**
 * open-slide · tests/scaffold.test.mjs
 *
 * Pure Node, zero third-party dependencies. Exercises scaffold-workspace.mjs:
 *   1. name sanitisation + marker production with --no-install --json
 *      (offline: --no-install only lays down the template, fetched from the hot
 *      npm cache — no network calls to the registry for dependencies)
 *   2. missing-node early stop: exit 3, three-platform guidance, no npx
 *   3. NEGATIVE CONTROL: a mutated copy of the scaffold (early-stop short-circuited)
 *      must make check #2 fail. If the mutant passes, our detection is toothless.
 *
 * Every check prints PASS/FAIL, the script exits 1 on any failure, and all
 * temporary fixtures are removed before exit.
 */

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const SKILL_ROOT = resolve(SCRIPT_DIR, '..');
const SCAFFOLD = join(SKILL_ROOT, 'scripts', 'scaffold-workspace.mjs');

const results = [];
let failed = false;

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  if (!ok) failed = true;
  const tag = ok ? 'PASS' : 'FAIL';
  process.stdout.write(`[${tag}] ${name}${detail ? ` — ${detail}` : ''}\n`);
}

function runNode(args, opts = {}) {
  const r = spawnSync(process.execPath, args, {
    encoding: 'utf8',
    timeout: opts.timeout ?? 180000,
    cwd: opts.cwd,
    env: opts.env ?? process.env,
  });
  return {
    status: typeof r.status === 'number' ? r.status : null,
    stdout: r.stdout || '',
    stderr: r.stderr || '',
  };
}

function parseJson(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

const work = mkdtempSync(join(tmpdir(), 'open-slide-scaffold-test-'));

try {
  // ---------------------------------------------------------------------
  // #1 happy path: sanitised dir name + markers + --json shape
  // ---------------------------------------------------------------------
  const happyRoot = mkdtempSync(join(work, 'happy-'));
  const happy = runNode([SCAFFOLD, '--dir', 'my deck', '--no-install', '--json'], {
    cwd: happyRoot,
    timeout: 180000,
  });

  process.stdout.write('\n--- #1 raw stdout (tail) ---\n' + happy.stdout.slice(-1500) + '\n--- #1 raw stderr (tail) ---\n' + happy.stderr.slice(-800) + '\n\n');

  const happyJson = parseJson(happy.stdout);
  record('happy: exit 0', happy.status === 0, `exit=${happy.status}`);
  record('happy: --json parses', Boolean(happyJson));
  record(
    'happy: --json shape {ok,exitCode,requestedDir,sanitizedDir,ranInit,init,doctor}',
    Boolean(happyJson && typeof happyJson.ok === 'boolean' && typeof happyJson.exitCode === 'number' && 'requestedDir' in happyJson && 'sanitizedDir' in happyJson && typeof happyJson.ranInit === 'boolean' && 'init' in happyJson && 'doctor' in happyJson),
    happyJson ? `keys=${Object.keys(happyJson).join(',')}` : 'no json',
  );
  record('happy: dir name sanitised "my deck" -> "my-deck"', happyJson?.sanitizedDir === 'my-deck', `sanitizedDir=${happyJson?.sanitizedDir}`);
  record('happy: rename reported', happyJson?.dirRenamed === true, `renameNote=${JSON.stringify(happyJson?.renameNote)}`);

  const deckRoot = join(happyRoot, 'my-deck');
  const markers = {
    'open-slide.config.ts': existsSync(join(deckRoot, 'open-slide.config.ts')),
    'slides/': existsSync(join(deckRoot, 'slides')),
    '@open-slide/core dep': false,
  };
  if (existsSync(join(deckRoot, 'package.json'))) {
    try {
      const pkg = JSON.parse(readFileSync(join(deckRoot, 'package.json'), 'utf8'));
      markers['@open-slide/core dep'] = Boolean(pkg?.dependencies?.['@open-slide/core']);
    } catch {
      markers['@open-slide/core dep'] = false;
    }
  }
  record(
    'happy: markers present (open-slide.config.ts + slides/ + package.json @open-slide/core)',
    Object.values(markers).every(Boolean),
    JSON.stringify(markers),
  );
  record('happy: npx was actually run (ranInit true)', happyJson?.ranInit === true);

  // ---------------------------------------------------------------------
  // #2 missing-node early stop: exit 3, guidance, NO npx
  // ---------------------------------------------------------------------
  const missRoot = mkdtempSync(join(work, 'miss-'));
  const miss = runNode([SCAFFOLD, '--dir', 'my-deck', '--no-install', '--json', '--detect-simulate', 'missing-node'], {
    cwd: missRoot,
    timeout: 60000,
  });
  const missJson = parseJson(miss.stdout);

  process.stdout.write('\n--- #2 raw stdout (tail) ---\n' + miss.stdout.slice(-1200) + '\n\n');

  record('missing-node: exit 3', miss.status === 3, `exit=${miss.status}`);
  record('missing-node: guidance contains three platforms', /winget install OpenJS\.NodeJS\.LTS/.test(miss.stdout) && /brew install node/.test(miss.stdout) && /nvm-sh\/nvm\/v0\.40\.1\/install\.sh/.test(miss.stdout));
  record('missing-node: guidance says "reply installed"', /回复「已安装」/.test(miss.stdout) || /reply "installed"/.test(miss.stdout));
  record('missing-node: ranInit === false (no npx)', missJson?.ranInit === false, `ranInit=${missJson?.ranInit}; init=${JSON.stringify(missJson?.init)}`);
  record('missing-node: init section empty', !missJson?.init, `init=${JSON.stringify(missJson?.init)}`);
  record('missing-node: target dir NOT created (nothing scaffolded)', !existsSync(join(missRoot, 'my-deck')));

  // ---------------------------------------------------------------------
  // #3 NEGATIVE CONTROL: break the early stop, missing-node must go red
  // ---------------------------------------------------------------------
  const mutantDir = mkdtempSync(join(work, 'mutant-'));
  mkdirSync(join(mutantDir, 'scripts'), { recursive: true });
  const mutantPath = join(mutantDir, 'scripts', 'scaffold-workspace.mjs');
  const src = readFileSync(SCAFFOLD, 'utf8');
  // Short-circuit the gate so a missing node no longer stops the run.
  const mutated = src.replace('if (gate !== null) {', 'if (false) { // MUTANT: early-stop short-circuited\n    const gate = null;');
  if (mutated === src) {
    record('negative-control: mutation applied', false, 'could not locate the early-stop guard to mutate');
  } else {
    writeFileSync(mutantPath, mutated);
    copyFileSync(join(SCRIPT_DIR, '..', 'scripts', 'doctor.mjs'), join(mutantDir, 'scripts', 'doctor.mjs'));

    const mutRoot = mkdtempSync(join(work, 'mutrun-'));
    const mut = runNode([mutantPath, '--dir', 'my-deck', '--no-install', '--json', '--detect-simulate', 'missing-node'], {
      cwd: mutRoot,
      timeout: 180000,
    });
    const mutJson = parseJson(mut.stdout);
    const mutantStillStops = mut.status === 3;
    record(
      'negative-control: mutant no longer stops on missing-node (i.e. our positive check is meaningful)',
      !mutantStillStops,
      `mutant exit=${mut.status}; ranInit=${mutJson?.ranInit ?? 'n/a'}`,
    );
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

process.stdout.write('\n');
const passed = results.filter((r) => r.ok).length;
process.stdout.write(`scaffold.test.mjs: ${passed}/${results.length} passed\n`);
if (failed) {
  process.stdout.write('RESULT: FAIL\n');
  process.exit(1);
}
process.stdout.write('RESULT: PASS\n');
