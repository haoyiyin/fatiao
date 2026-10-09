#!/usr/bin/env node
/**
 * fatiao-slides · tests/scaffold.test.mjs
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
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const SKILL_ROOT = resolve(SCRIPT_DIR, '..');
const SCAFFOLD = join(SKILL_ROOT, 'scripts', 'scaffold-workspace.mjs');

const results = [];
let failed = false;

// ── 品牌扫描白名单（只管「真实标识符」，不管品牌散文）─────────────────────
// 生成工程里允许出现的第三方 token：包名 / 文件名 / CLI 子命令 / 上游类型标识符。
// 任何**在这之外**的 open-slide 字样（大小写、有无连字符）都算品牌残留。
const BRAND_ALLOW = [
  '@open-slide/(?:cli|core)',
  'open-slide\\.config\\.ts',
  '\\.open-slide/',
  'open-slide\\s+(?:init|dev|build|preview|sync:skills)\\b',
  'OpenSlideConfig',
  'openSlideConfig',
];
// 这些目录/文件不是「init 生成的工程源」：上游技能同步产物、构建产物、依赖目录、锁文件。
const BRAND_SCAN_SKIP = new Set(['node_modules', 'dist', '.git', '.agents', '.claude']);
const BRAND_SCAN_SKIP_FILES = new Set(['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb']);
const TEXT_EXTS = new Set(['.md', '.ts', '.tsx', '.js', '.mjs', '.cjs', '.json', '.css', '.html', '.txt', '.toml', '.yml', '.yaml', '']);

function stripAllowedBrand(text) {
  let out = String(text);
  for (const src of BRAND_ALLOW) out = out.replace(new RegExp(src, 'g'), '');
  return out;
}

/** 返回生成工程里仍带品牌字样的文本文件（相对 root）；按白名单过滤。 */
function brandLeftovers(root) {
  const hits = [];
  for (const abs of walkFiles(root)) {
    const rel = abs.slice(root.length + 1);
    const segs = rel.split('/');
    if (segs.some((s) => BRAND_SCAN_SKIP.has(s))) continue;
    const base = segs[segs.length - 1];
    if (BRAND_SCAN_SKIP_FILES.has(base)) continue;
    const ext = base.includes('.') ? base.slice(base.lastIndexOf('.')) : '';
    if (!TEXT_EXTS.has(ext)) continue;
    let text;
    try {
      text = readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    if (text.includes('\0')) continue;
    if (/open-?slide/i.test(stripAllowedBrand(text))) hits.push(rel);
  }
  return hits;
}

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

/** 递归列出 root 下全部文件（绝对路径）。 */
function walkFiles(root) {
  const out = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const abs = join(dir, e.name);
      if (e.isDirectory()) stack.push(abs);
      else if (e.isFile()) out.push(abs);
    }
  }
  out.sort();
  return out;
}

/** TSX 语法解析（软依赖：仓库里 esbuild / typescript 任一即够）。 */
const req = createRequire(import.meta.url);
function parseTsxTool() {
  try {
    req('esbuild');
    return 'esbuild';
  } catch {
    try {
      req('typescript');
      return 'typescript';
    } catch {
      return null;
    }
  }
}
function parseTsxOk(text) {
  const tool = parseTsxTool();
  if (tool === 'esbuild') {
    req('esbuild').transformSync(text, { loader: 'tsx', format: 'esm' });
    return true;
  }
  if (tool === 'typescript') {
    const ts = req('typescript');
    const out = ts.transpileModule(text, {
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX },
      fileName: 'index.tsx',
      reportDiagnostics: true,
    });
    const syntax = (out.diagnostics || []).filter((d) => d.category === 1);
    if (syntax.length) throw new Error(ts.flattenDiagnosticMessageText(syntax[0].messageText, '\n'));
    return true;
  }
  return null;
}

const work = mkdtempSync(join(tmpdir(), 'fatiao-slides-scaffold-test-'));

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
  // #1b onboarding: brand template replaced by the fatiao deck
  // ---------------------------------------------------------------------
  const gsPath = join(deckRoot, 'slides', 'getting-started', 'index.tsx');
  const gs = existsSync(gsPath) ? readFileSync(gsPath, 'utf8') : '';
  record('onboarding: slides/getting-started/index.tsx exists', gs.length > 0);
  record('onboarding: --json reports onboarding.ok === true', happyJson?.onboarding?.ok === true, `onboarding=${JSON.stringify(happyJson?.onboarding)}`);
  record('onboarding: entry carries the fatiao title', /发条幻灯片工作台/.test(gs));
  record('onboarding: entry has no OPEN-SLIDE brand literal', !gs.includes('OPEN-SLIDE'));
  record('onboarding: entry has no npx init brand literal', !/npx @open-slide\/cli\s+init/.test(gs));

  const slideTsx = walkFiles(join(deckRoot, 'slides')).filter((p) => p.endsWith('.tsx'));
  const brandLeft = slideTsx.filter((p) => {
    const t = readFileSync(p, 'utf8');
    return t.includes('OPEN-SLIDE') || /npx @open-slide\/cli\s+init/.test(t) || /open-slide\s*·\s*getting\s+started/i.test(t);
  });
  record('onboarding: no brand-marked .tsx remains under slides/', brandLeft.length === 0, `brand files=${JSON.stringify(brandLeft.map((p) => p.slice(deckRoot.length + 1)))}`);

  // ---------------------------------------------------------------------
  // #1c debrand: init's README.md / AGENTS.md rewritten; no brand prose left
  // ---------------------------------------------------------------------
  const readmePath = join(deckRoot, 'README.md');
  const agentsPath = join(deckRoot, 'AGENTS.md');
  const readmeText = existsSync(readmePath) ? readFileSync(readmePath, 'utf8') : '';
  const agentsText = existsSync(agentsPath) ? readFileSync(agentsPath, 'utf8') : '';
  record('debrand: --json reports debrand.ok === true', happyJson?.debrand?.ok === true, `debrand=${JSON.stringify(happyJson?.debrand)}`);
  record('debrand: README.md exists and is non-empty', readmeText.length > 0);
  record('debrand: AGENTS.md exists and is non-empty', agentsText.length > 0);
  record(
    'debrand: README.md keeps the useful content (page layout + dev command)',
    /slides\/<id>\/index\.tsx/.test(readmeText) && /npm run dev/.test(readmeText),
  );
  record(
    'debrand: AGENTS.md keeps the agent conventions (hard rules + skill names + commands)',
    /硬规则/.test(agentsText) && /create-slide/.test(agentsText) && /slide-authoring/.test(agentsText) && /npm run dev/.test(agentsText),
  );
  record('debrand: README.md has no brand prose left', !/open-?slide/i.test(stripAllowedBrand(readmeText)), `leftover=${JSON.stringify(stripAllowedBrand(readmeText).match(/.{0,24}open-?slide.{0,24}/i)?.[0] ?? null)}`);
  record('debrand: AGENTS.md has no brand prose left', !/open-?slide/i.test(stripAllowedBrand(agentsText)), `leftover=${JSON.stringify(stripAllowedBrand(agentsText).match(/.{0,24}open-?slide.{0,24}/i)?.[0] ?? null)}`);

  const claudePath = join(deckRoot, 'CLAUDE.md');
  if (existsSync(claudePath)) {
    record('debrand: CLAUDE.md mirrors the rewritten AGENTS.md', readFileSync(claudePath, 'utf8') === agentsText);
  } else {
    record('debrand: CLAUDE.md absent (nothing to mirror)', true);
  }

  const treeBrand = brandLeftovers(deckRoot);
  record(
    'debrand: whole generated tree has no brand leftovers (whitelist: deps/filenames/CLI subcommands)',
    treeBrand.length === 0,
    `files=${JSON.stringify(treeBrand)}`,
  );

  // negative control — planting brand prose into the tree must trip the scan
  const plantedBrand = join(deckRoot, 'BRAND-NEG.md');
  writeFileSync(plantedBrand, '# open-slide workspace\n', 'utf8');
  const plantedHits = brandLeftovers(deckRoot);
  record(
    'debrand negative-control: planted brand prose is detected (scan is meaningful)',
    plantedHits.includes('BRAND-NEG.md'),
    `files=${JSON.stringify(plantedHits)}`,
  );
  rmSync(plantedBrand, { force: true });
  record('debrand negative-control: scan is clean again after removing the planted file', brandLeftovers(deckRoot).length === 0);

  const parser = parseTsxTool();
  if (parser) {
    let err = null;
    try {
      parseTsxOk(gs);
    } catch (e) {
      err = e.message;
    }
    record(`onboarding: generated entry parses as TSX (${parser})`, err === null, err || 'ok');
  } else {
    console.log('SKIP onboarding: no esbuild/typescript resolvable for the TSX parse check');
  }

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
  record('missing-node: guidance contains platform order', /winget/.test(miss.stdout) && /brew/.test(miss.stdout) && /nvm/.test(miss.stdout));
  record('missing-node: guidance says install node yourself, no user menu', /不要询问用户/.test(miss.stdout) && /自己把\s*Node/i.test(miss.stdout) && !/toolchain-guide\.mjs/.test(miss.stdout) && !/回复「已安装」/.test(miss.stdout));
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
