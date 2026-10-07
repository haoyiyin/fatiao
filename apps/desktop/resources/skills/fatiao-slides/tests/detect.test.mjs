#!/usr/bin/env node
/**
 * detect.test.mjs —— detect-toolchain.mjs 的自跑自断言单测（纯 Node，零依赖）
 *
 * 运行：
 *   node tests/detect.test.mjs
 *
 * 覆盖 `--simulate` 的确定性 seam：
 *   ok           → exit 0
 *   missing-node → exit 3，stdout 含「需要 Node.js」+ 三平台安装命令 + 「自动安装」指令，
 *                  且【无】npx 痕迹、【无】sudo、【无】「回复/任选」菜单措辞
 *   old-node     → exit 4，打印实测版本 v18.20.4 与门限 ^20.19 / >=22.12
 *   no-pm        → exit 5
 *   no-git       → exit 0（git 可选）
 *
 * 变异验证（负向对照）由外部驱动：设置 SLIDES_DETECT_BIN 指向被打坏的副本，
 * 本脚本必须变红。见 lane report。
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const DETECT =
  process.env.SLIDES_DETECT_BIN || path.resolve(here, '..', 'scripts', 'detect-toolchain.mjs');

let failed = 0;
function check(name, cond, detail) {
  if (cond) {
    console.log(`PASS ${name}`);
  } else {
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
    failed++;
  }
}

function runSimulate(mode, extra = []) {
  const r = spawnSync(process.execPath, [DETECT, '--simulate', mode, ...extra], { encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}

// ── ok ───────────────────────────────────────────────────────────────────────
{
  const r = runSimulate('ok');
  check('simulate ok → exit 0', r.code === 0, `got exit ${r.code}`);
}

// ── missing-node ──────────────────────────────────────────────────────────────
{
  const r = runSimulate('missing-node');
  check('missing-node → exit 3', r.code === 3, `got exit ${r.code}`);
  check('missing-node → 含「需要 Node.js」', r.out.includes('需要 Node.js'));
  check('missing-node → 含 Windows 安装命令', r.out.includes('winget install OpenJS.NodeJS.LTS'));
  check('missing-node → 含 macOS 安装命令', r.out.includes('brew install node'));
  check('missing-node → 含 Linux 安装命令', r.out.includes('nvm-sh/nvm/v0.40.1/install.sh'));
  check('missing-node → 含「自动安装」指令', r.out.includes('自动安装'));
  check('missing-node → 指向 toolchain-guide --install', r.out.includes('toolchain-guide.mjs --install'));
  check('missing-node → 不问用户/不给菜单（无「回复」「任选」）', !r.out.includes('回复') && !r.out.includes('任选'));
  check('missing-node → 无 npx 痕迹', !r.out.includes('npx'));
  check('missing-node → 无 sudo', !/\bsudo\b/.test(r.out));
  check('missing-node → 实测行 node=(not found)', r.out.includes('node=(not found)'));
}

// ── old-node ──────────────────────────────────────────────────────────────────
{
  const r = runSimulate('old-node');
  check('old-node → exit 4', r.code === 4, `got exit ${r.code}`);
  check('old-node → 打印实测版本 v18.20.4', r.out.includes('v18.20.4'));
  check('old-node → 打印门限 ^20.19', r.out.includes('^20.19'));
  check('old-node → 打印门限 >=22.12', r.out.includes('>=22.12'));
  check('old-node → 含三平台命令', r.out.includes('winget install OpenJS.NodeJS.LTS') && r.out.includes('brew install node') && r.out.includes('nvm-sh/nvm/v0.40.1/install.sh'));
}

// ── no-pm ────────────────────────────────────────────────────────────────────
{
  const r = runSimulate('no-pm');
  check('no-pm → exit 5', r.code === 5, `got exit ${r.code}`);
  check('no-pm → 含 pnpm/corepack 自动安装', r.out.includes('corepack') && r.out.includes('自动'));
}

// ── no-git（git 可选，仍应 exit 0）──────────────────────────────────────────────
{
  const r = runSimulate('no-git');
  check('no-git → 仍 exit 0', r.code === 0, `got exit ${r.code}`);
}

// ── --json 形状 ───────────────────────────────────────────────────────────────
{
  const r = runSimulate('ok', ['--json']);
  let parsed = null;
  try {
    parsed = JSON.parse(r.out);
  } catch {
    /* keep null */
  }
  check('--json 可解析', parsed !== null, r.out.slice(0, 120));
  if (parsed) {
    check('--json ok=true', parsed.ok === true);
    check('--json node.ok=true', parsed.node && parsed.node.ok === true);
    check('--json pm.found=true', parsed.pm && parsed.pm.found === true);
    check('--json 有 guidance 数组', Array.isArray(parsed.guidance));
    check('--json 有 platform', typeof parsed.platform === 'string');
  }
}

if (failed > 0) {
  console.log(`\n${failed} case(s) FAILED`);
  process.exit(1);
}
console.log('\nall cases PASSED');
process.exit(0);
