#!/usr/bin/env node
/**
 * onboarding.test.mjs — fatiao 入门页（脚手架 init 后铺设）的自跑自断言单测。
 *
 * 断言：
 *   1) 技能自带入门页资产存在、是合法 TSX（esbuild / typescript 真解析）、
 *      符合页约定（design / meta / `export default [...] satisfies Page[]`、3–5 页）。
 *   2) 资产本身不含品牌文案（`OPEN-SLIDE` / `npx @open-slide/cli init`）。
 *   3) plantOnboarding() 在 init 风格夹具上：删品牌模板、铺发条入门页、不碰别人的 slide。
 *   4) 判据按**内容**命中，不只看目录名（负向对照）：
 *      - 改名为 brand-deck 但仍含 `npx @open-slide/cli init` → 必删；
 *      - 只 import `@open-slide/core` 的正常 slide → 必留（判据不得过宽）。
 *
 * 纯 Node；TSX 解析优先用仓库已有的 esbuild，取不到再退回 typescript，两者都没有则
 * 明确 SKIP 该条（结构断言仍照跑）。零新增依赖。
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { isBrandOnboarding, plantOnboarding } from '../scripts/scaffold-workspace.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const ASSET = join(ROOT, 'assets', 'onboarding', 'getting-started', 'index.tsx');
const BRAND_LITERALS = ['OPEN-SLIDE', 'npx @open-slide/cli init'];

let n = 0;
let failed = 0;
const ok = (cond, label) => {
  n++;
  if (!cond) failed++;
  console.log(`${cond ? 'PASS' : 'FAIL'} ${label}`);
};

// ── TSX 解析器（软依赖）─────────────────────────────────────────────────────
const req = createRequire(import.meta.url);
let parseTool = null;
try {
  req('esbuild');
  parseTool = 'esbuild';
} catch {
  try {
    req('typescript');
    parseTool = 'typescript';
  } catch {
    parseTool = null;
  }
}
function parseTsx(text) {
  if (parseTool === 'esbuild') {
    req('esbuild').transformSync(text, { loader: 'tsx', format: 'esm' });
    return true;
  }
  if (parseTool === 'typescript') {
    const ts = req('typescript');
    const out = ts.transpileModule(text, {
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX },
      fileName: 'index.tsx',
      reportDiagnostics: true,
    });
    const syntax = (out.diagnostics || []).filter((d) => d.category === 1); // Error
    if (syntax.length) throw new Error(ts.flattenDiagnosticMessageText(syntax[0].messageText, '\n'));
    return true;
  }
  return null;
}

// ── 1) 资产存在 + 合法 TSX + 页约定 ────────────────────────────────────────
ok(existsSync(ASSET), `onboarding asset exists (${ASSET.slice(ROOT.length + 1)})`);
const asset = existsSync(ASSET) ? readFileSync(ASSET, 'utf8') : '';

if (parseTool) {
  let parseErr = null;
  try {
    parseTsx(asset);
  } catch (e) {
    parseErr = e.message;
  }
  ok(parseErr === null, `onboarding asset parses as TSX (${parseTool})${parseErr ? ` — ${parseErr}` : ''}`);
} else {
  console.log('SKIP onboarding asset TSX parse (no esbuild/typescript resolvable)');
}

ok(/export const design\s*:\s*DesignSystem\s*=/.test(asset), 'asset declares `export const design: DesignSystem`');
ok(/export const meta\s*:\s*SlideMeta\s*=/.test(asset), 'asset declares `export const meta: SlideMeta`');
ok(/satisfies Page\[\]/.test(asset), 'asset default export uses `satisfies Page[]`');
const pageCount = (asset.match(/:\s*Page\s*=/g) || []).length;
ok(pageCount >= 3 && pageCount <= 5, `asset defines 3–5 pages (got ${pageCount})`);
ok(/发条幻灯片工作台/.test(asset), 'asset carries the fatiao onboarding title');

// ── 2) 资产不含品牌文案 ─────────────────────────────────────────────────────
for (const lit of BRAND_LITERALS) {
  ok(!asset.includes(lit), `asset has no brand literal ${JSON.stringify(lit)}`);
}
ok(!isBrandOnboarding(asset), 'isBrandOnboarding(asset) === false (framework import is not a brand marker)');
ok(isBrandOnboarding('<div>OPEN-SLIDE</div>'), 'isBrandOnboarding detects the uppercase brand title');
ok(isBrandOnboarding('run npx @open-slide/cli init my-deck'), 'isBrandOnboarding detects the brand command');

// ── 3) plantOnboarding 端到端（tmp 夹具）──────────────────────────────────
const work = mkdtempSync(join(tmpdir(), 'fatiao-slides-onboarding-'));
try {
  const root = join(work, 'deck');
  mkdirSync(join(root, 'slides', 'getting-started'), { recursive: true });
  mkdirSync(join(root, 'slides', 'user-deck'), { recursive: true });
  writeFileSync(
    join(root, 'slides', 'getting-started', 'index.tsx'),
    "export default [() => <div>OPEN-SLIDE · GETTING STARTED — npx @open-slide/cli init</div>];\n",
    'utf8',
  );
  writeFileSync(join(root, 'slides', 'user-deck', 'index.tsx'), '// user slide, must survive\n', 'utf8');

  const r = plantOnboarding(root);
  ok(r.ok === true, 'plantOnboarding succeeded');
  ok(r.removed.includes('getting-started'), `plantOnboarding removed the brand template (removed=${JSON.stringify(r.removed)})`);
  const planted = join(root, 'slides', 'getting-started', 'index.tsx');
  ok(existsSync(planted), 'plantOnboarding wrote slides/getting-started/index.tsx');
  ok(readFileSync(planted, 'utf8') === asset, 'planted entry is byte-identical to the shipped asset');
  ok(readFileSync(join(root, 'slides', 'user-deck', 'index.tsx'), 'utf8') === '// user slide, must survive\n', 'plantOnboarding left the user slide untouched');

  // ── 4) 判据按内容命中（负向对照）─────────────────────────────────────────
  const root2 = join(work, 'deck2');
  mkdirSync(join(root2, 'slides', 'brand-deck'), { recursive: true });
  mkdirSync(join(root2, 'slides', 'legit-deck'), { recursive: true });
  writeFileSync(
    join(root2, 'slides', 'brand-deck', 'index.tsx'),
    "export default [() => <div>npx @open-slide/cli init</div>];\n",
    'utf8',
  );
  writeFileSync(
    join(root2, 'slides', 'legit-deck', 'index.tsx'),
    "import type { Page } from '@open-slide/core';\nconst P: Page = () => <div>ok</div>;\nexport default [P];\n",
    'utf8',
  );
  const r2 = plantOnboarding(root2);
  ok(r2.ok === true, 'plantOnboarding succeeded on second fixture');
  ok(r2.removed.includes('brand-deck'), `content marker removes a renamed brand slide (removed=${JSON.stringify(r2.removed)})`);
  ok(existsSync(join(root2, 'slides', 'legit-deck', 'index.tsx')), 'a slide that only imports @open-slide/core is NOT removed (marker is precise)');
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log(`\nonboarding.test: ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
