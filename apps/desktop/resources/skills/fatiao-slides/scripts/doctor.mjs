#!/usr/bin/env node
/**
 * fatiao-slides · doctor.mjs
 *
 * Validates that an existing directory is a usable fatiao-slides workspace and
 * prints the exact next action for whatever is missing.
 *
 * Contract (frozen, PLAN §7.2 + RULING R4):
 *   A directory is an fatiao-slides workspace iff
 *     1. <root>/package.json exists and dependencies["@open-slide/core"] exists
 *     2. <root>/open-slide.config.ts exists
 *     3. <root>/slides/ exists
 *   Non-fatal signals (never make the run fail):
 *     · <root>/node_modules/@open-slide/core/package.json  -> deps installed
 *     · <root>/.agents/skills/                             -> upstream skills synced
 *     · <root>/node_modules/.open-slide/current.json       -> dev-server runtime cursor
 *
 * Discipline (hard rules):
 *   · pure Node, zero third-party dependencies
 *   · does not install anything, does not write global config, does not change PATH,
 *     does not touch the network
 *
 * CLI:
 *   node doctor.mjs [--dir <dir>] [--root <abs>] [--json] [--help]
 *   --dir  is resolved relative to the current working directory (default ".").
 *   --root is an absolute path and wins over --dir.
 *
 * Exit: 0 = no error-level failure (warnings do not count) / 1 = at least one error.
 * JSON: { root, ok, checks:[{id,level,ok,detail}], actions:[...] }
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CODES = {
  E_NOT_WORKSPACE: 'E_NOT_WORKSPACE',
  E_DEPS_MISSING: 'E_DEPS_MISSING',
  E_SKILLS_MISSING: 'E_SKILLS_MISSING',
  E_NO_SLIDES: 'E_NO_SLIDES',
  W_RUNTIME_CURSOR: 'W_RUNTIME_CURSOR',
};

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function hasCoreDependency(root) {
  const pkg = readJson(join(root, 'package.json'));
  if (!pkg || typeof pkg !== 'object') return false;
  const deps = pkg.dependencies;
  return Boolean(deps && typeof deps === 'object' && deps['@open-slide/core']);
}

function countSkillDirs(root) {
  const dir = join(root, '.agents', 'skills');
  if (!existsSync(dir)) return 0;
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).length;
  } catch {
    return 0;
  }
}

function quote(p) {
  return /\s/.test(p) ? `"${p}"` : p;
}

/**
 * Inspect a workspace root. Pure: no side effects.
 * @param {string} root absolute path
 * @returns {{root:string, ok:boolean, checks:Array<{id:string,level:'error'|'warn',ok:boolean,detail:string}>, actions:string[]}}
 */
export function checkWorkspace(root) {
  const abs = resolve(root);
  const checks = [];
  const actions = [];
  const add = (id, level, ok, detail) => checks.push({ id, level, ok, detail });

  // 1. workspace root marker (open-slide.config.ts + dependencies["@open-slide/core"])
  const hasConfig = existsSync(join(abs, 'open-slide.config.ts'));
  const hasCoreDep = hasCoreDependency(abs);
  const isWorkspace = hasConfig && hasCoreDep;
  const missing = [];
  if (!hasConfig) missing.push('open-slide.config.ts');
  if (!hasCoreDep) missing.push('package.json dependencies["@open-slide/core"]');
  add(
    CODES.E_NOT_WORKSPACE,
    'error',
    isWorkspace,
    isWorkspace
      ? 'open-slide.config.ts + package.json dependencies["@open-slide/core"] present'
      : `missing ${missing.join(' + ')}`,
  );

  // 2. dependencies installed
  const corePkg = join(abs, 'node_modules', '@open-slide', 'core', 'package.json');
  const depsOk = existsSync(corePkg);
  add(
    CODES.E_DEPS_MISSING,
    'error',
    depsOk,
    depsOk
      ? 'node_modules/@open-slide/core/package.json present'
      : 'node_modules/@open-slide/core/package.json missing',
  );
  if (!depsOk) {
    actions.push(`cd ${quote(abs)} && npm install --no-audit --no-fund --prefer-offline`);
    actions.push(
      'if that times out / ETIMEDOUT / ECONNRESET / ENOTFOUND: retry the same command once, then use a mirror: ' +
        `cd ${quote(abs)} && npm install --registry=https://registry.npmmirror.com --no-audit --no-fund`,
    );
  }

  // 3. upstream skills synced (warning level)
  const skillDirs = countSkillDirs(abs);
  const skillsOk = skillDirs >= 1;
  add(
    CODES.E_SKILLS_MISSING,
    'warn',
    skillsOk,
    skillsOk ? `.agents/skills/ contains ${skillDirs} skill dir(s)` : '.agents/skills/ missing or empty',
  );
  if (!skillsOk) actions.push('npm run sync:skills');

  // 4. slides directory
  const slidesOk = existsSync(join(abs, 'slides'));
  add(CODES.E_NO_SLIDES, 'error', slidesOk, slidesOk ? 'slides/ present' : 'slides/ missing');

  // 5. dev-server runtime cursor (warning only — created only after `dev` has run)
  const cursorOk = existsSync(join(abs, 'node_modules', '.fatiao-slides', 'current.json'));
  add(
    CODES.W_RUNTIME_CURSOR,
    'warn',
    cursorOk,
    cursorOk
      ? 'node_modules/.open-slide/current.json present (dev-server runtime cursor)'
      : 'node_modules/.open-slide/current.json absent — expected unless the dev server has run; re-read it fresh every turn that uses a deictic reference',
  );

  const ok = checks.filter((c) => c.level === 'error').every((c) => c.ok);
  return { root: abs, ok, checks, actions };
}

function printHuman(report) {
  const out = [];
  out.push(`fatiao Slides doctor — ${report.root}`);
  out.push('');
  for (const c of report.checks) {
    const mark = c.ok ? 'OK  ' : c.level === 'error' ? 'FAIL' : 'WARN';
    out.push(`  [${mark}] ${c.id.padEnd(20)} ${c.detail}`);
  }
  if (report.actions.length) {
    out.push('');
    out.push('Next actions:');
    for (const a of report.actions) out.push(`  · ${a}`);
  }
  out.push('');
  out.push(report.ok ? 'Result: OK' : 'Result: FAIL (at least one error-level check failed)');
  process.stdout.write(out.join('\n') + '\n');
}

export function main(argv = process.argv.slice(2)) {
  const opts = { dir: '.', root: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--dir') opts.dir = argv[++i] ?? '.';
    else if (a === '--root') opts.root = argv[++i] ?? null;
    else if (a.startsWith('--dir=')) opts.dir = a.slice(6);
    else if (a.startsWith('--root=')) opts.root = a.slice(7);
  }

  if (opts.help) {
    process.stdout.write(
      'Usage: node doctor.mjs [--dir <dir>] [--root <abs>] [--json]\n' +
        '  --dir   workspace directory relative to cwd (default ".")\n' +
        '  --root  absolute workspace root (wins over --dir)\n' +
        '  --json  machine-readable report\n',
    );
    return 0;
  }

  const root = opts.root ? resolve(opts.root) : resolve(process.cwd(), opts.dir);
  const report = checkWorkspace(root);

  if (opts.json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  else printHuman(report);

  return report.ok ? 0 : 1;
}

const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  process.exitCode = main();
}
