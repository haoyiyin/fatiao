#!/usr/bin/env node
/**
 * toolchain.test.mjs —— toolchain-guide.mjs 的自跑自断言单测（纯 Node，零依赖）
 *
 * 断言（R2：缺工具链自己装，不问用户）：
 *   1) 三平台计划顺序正确（node 用户级优先 → 系统兜底；pm；git）；
 *   2) 计划里没有「问用户」措辞（无「回复/任选/请选择/已安装」），也没有 sudo 字样；
 *   3) `--install --dry-run` 真的按计划打印 `[dry-run]` 命令并 exit 0（证明 --install 无需 --yes）；
 *   4) 便携安装计划（官方 tar/zip → 用户目录）文件名/URL 正确；
 *   5) 负向对照：把 --install 改成 fail-closed 的副本必须让断言 3 变红。
 *
 * 运行：node tests/toolchain.test.mjs
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { portablePlan } from '../scripts/toolchain-guide.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const GUIDE = join(HERE, '..', 'scripts', 'toolchain-guide.mjs');

let failed = 0;
function check(name, cond, detail) {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${!cond && detail ? ` — ${detail}` : ''}`);
  if (!cond) failed++;
}

function run(args, opts = {}) {
  const r = spawnSync(process.execPath, [opts.bin || GUIDE, ...args], { encoding: 'utf8', env: opts.env || process.env });
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}

function planJson(platform) {
  const r = run(['--platform', platform, '--json']);
  let parsed = null;
  try {
    parsed = JSON.parse(r.out);
  } catch {
    /* keep null */
  }
  return { code: r.code, out: r.out, parsed };
}

// ── 1) 三平台计划顺序 ─────────────────────────────────────────────────────────
{
  const win = planJson('win32');
  const ids = (win.parsed?.steps || []).map((s) => s.id);
  check('win32 计划可解析', Array.isArray(win.parsed?.steps), win.out.slice(0, 120));
  check('win32 node 顺序 winget → nvm-windows → 官方 zip', ids.indexOf('winget') < ids.indexOf('nvm-windows') && ids.indexOf('nvm-windows') < ids.indexOf('portable-zip'));
  check('win32 含 pm/git 计划', ids.includes('corepack') && ids.includes('winget-git'));

  const mac = planJson('darwin');
  const macIds = (mac.parsed?.steps || []).map((s) => s.id);
  check('darwin node 顺序 brew → 官方 tar → nvm → 官方 pkg', macIds.indexOf('brew') < macIds.indexOf('portable-tar') && macIds.indexOf('portable-tar') < macIds.indexOf('nvm') && macIds.indexOf('nvm') < macIds.indexOf('official-pkg'));

  const lin = planJson('linux');
  const linIds = (lin.parsed?.steps || []).map((s) => s.id);
  check('linux node 顺序 nvm → 官方 tar → 发行版包管理', linIds.indexOf('nvm') < linIds.indexOf('portable-tar') && linIds.indexOf('portable-tar') < linIds.indexOf('apt'));
  check('linux 含 dnf/pacman 兜底', linIds.includes('dnf') && linIds.includes('pacman'));
}

// ── 2) 无「问用户」措辞、无 sudo ───────────────────────────────────────────────
{
  const plans = ['win32', 'darwin', 'linux'].map((p) => run(['--platform', p]).out).join('\n');
  check('计划无「回复/任选/请选择/已安装」菜单措辞', !/回复|任选|请选择|已安装|reply "installed"/.test(plans));
  check('计划无 sudo 字样', !/\bsudo\b/.test(plans));
  check('计划含自动安装说明', plans.includes('自动安装') && plans.includes('--install'));
}

// ── 3) --install --dry-run 真跑计划（无需 --yes）──────────────────────────────
{
  const r = run(['--platform', 'linux', '--install', '--dry-run', '--missing', 'node', '--simulate-missing', 'node']);
  check('--install --dry-run 不加 --yes 也执行（exit 0）', r.code === 0, `exit=${r.code}`);
  check('--install --dry-run 打印 [dry-run] 命令', /\[dry-run\]/.test(r.out));
  check('--install --dry-run 覆盖 nvm 与官方 tar', /nvm-sh\/nvm/.test(r.out) && /node-v22\.12\.0-linux/.test(r.out));
  check('--install --dry-run 不问用户', !/回复|任选|请选择/.test(r.out));
  check('--install 自验顺序 node → pm', !/npm\/pnpm/.test(r.out) || r.out.indexOf('▶ node') < r.out.indexOf('▶ npm/pnpm'));
}

// ── 4) 便携安装计划 ───────────────────────────────────────────────────────────
{
  const w = portablePlan('win32', 'x64');
  check('portable win32 x64 = 官方 zip', w.url === 'https://nodejs.org/dist/v22.12.0/node-v22.12.0-win-x64.zip', w.url);
  const m = portablePlan('darwin', 'arm64');
  check('portable darwin arm64 = 官方 tar.gz', m.url.endsWith('node-v22.12.0-darwin-arm64.tar.gz'), m.url);
  const l = portablePlan('linux', 'x64');
  check('portable linux x64 = 官方 tar.xz', l.url.endsWith('node-v22.12.0-linux-x64.tar.xz'), l.url);
  check('portable 解压到用户目录', l.extractDir.includes(`${join('.local', 'share', 'fatiao-slides', 'node')}`), l.extractDir);
}

// ── 5) 负向对照 ───────────────────────────────────────────────────────────────
{
  const tmp = mkdtempSync(join(tmpdir(), 'fatiao-slides-toolchain-'));
  try {
    const mutant = join(tmp, 'toolchain-guide.mjs');
    const src = readFileSync(GUIDE, 'utf8');
    const mutated = src.replace('if (!args.install) return EXIT.OK;', 'if (!args.install || true) return EXIT.NO_NODE; // MUTANT: fail-closed even in dry-run');
    if (mutated === src) {
      check('negative-control: mutation applied', false, 'could not locate the install guard');
    } else {
      writeFileSync(mutant, mutated);
      const r = run(['--platform', 'linux', '--install', '--dry-run', '--missing', 'node', '--simulate-missing', 'node'], { bin: mutant });
      check('negative-control: fail-closed mutant no longer exits 0 in dry-run', r.code !== 0, `mutant exit=${r.code}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

console.log(`\ntoolchain.test: ${failed === 0 ? 'PASS' : `FAIL (${failed})`}`);
process.exit(failed ? 1 : 0);
