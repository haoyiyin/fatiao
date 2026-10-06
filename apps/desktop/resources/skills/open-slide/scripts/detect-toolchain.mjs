#!/usr/bin/env node
/**
 * detect-toolchain.mjs —— open-slide 技能的工具链探测（纯 Node，零依赖）
 *
 * 职责（只做这四件事）：
 *   1) 只读探测 node / npm / pnpm / yarn / bun / git 的版本号；
 *   2) 用自实现的 semver 子集判断 node 是否满足 `^20.19.0 || >=22.12.0`；
 *   3) 缺 node / node 太老时内联打印用户可见提示（中英各一，取自规格模板）；
 *   4) 用退出码把「缺什么」机械地表达出来，供上层脚本（scaffold-workspace.mjs）
 *      fail-closed 使用。
 *
 * 用法：
 *   node detect-toolchain.mjs [--json] [--simulate ok|missing-node|old-node|no-pm|no-git]
 *
 * 退出码：
 *   0 = 全部满足 / 3 = 缺 node / 4 = node 版本太低 /
 *   5 = 有 node 但缺 npm+pnpm / 6 = 其余必需项缺失
 *
 * ─────────────────────────────────────────────────────────────
 * 【禁止行为 · 硬约束】（tests/detect.test.mjs 会断言）
 *   · 不安装任何东西：绝不执行安装/写盘类子命令；
 *   · 不写任何全局配置：不碰 `npm config`、不生成/改写 `.npmrc`、不动全局 prefix；
 *   · 不改 PATH / 不改进程环境；
 *   · 不联网：所有外部命令都是 `<tool> -v` / `git --version` 之类的本地只读探测；
 *   · 唯一的「非只读」能力是 `--simulate`，它只改本进程内的判定输入，不改真实环境。
 *
 * 可移植性：只用 node 内置模块（node:child_process / node:process），
 * 路径全部由 import.meta.url 推导，不写死任何机器绝对路径。
 * ─────────────────────────────────────────────────────────────
 */
import { spawnSync } from 'node:child_process';
import process from 'node:process';

/** node 版本门，与 @open-slide/core / @open-slide/cli 的 engines 完全一致 */
const GATE_LABEL = '^20.19.0 || >=22.12.0';

const EXIT = { OK: 0, MISSING_NODE: 3, OLD_NODE: 4, NO_PM: 5, MISSING_REQ: 6 };

/** --simulate 的确定性输入表：给自检用，保证离线可复现（不改 PATH、不改环境） */
const SIM = {
  ok: { node: 'v22.22.0', npm: '10.9.4', pnpm: null, yarn: null, bun: null, git: 'git version 2.43.0' },
  'missing-node': { node: null, npm: null, pnpm: null, yarn: null, bun: null, git: 'git version 2.43.0' },
  'old-node': { node: 'v18.20.4', npm: '10.9.4', pnpm: null, yarn: null, bun: null, git: 'git version 2.43.0' },
  'no-pm': { node: 'v22.22.0', npm: null, pnpm: null, yarn: null, bun: null, git: 'git version 2.43.0' },
  'no-git': { node: 'v22.22.0', npm: '10.9.4', pnpm: null, yarn: null, bun: null, git: null },
};

// ── 参数解析 ────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const out = { json: false, simulate: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') out.json = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--simulate') {
      out.simulate = argv[++i] ?? null;
    } else if (a.startsWith('--simulate=')) {
      out.simulate = a.slice('--simulate='.length);
    } else if (!a.startsWith('--')) {
      // 兼容位：位置参数当作 simulate 值
      if (!out.simulate) out.simulate = a;
    }
  }
  return out;
}

// ── semver 子集（major.minor.patch，不引入任何依赖）────────────────────────────
function parseVersion(input) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(input == null ? '' : input).trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}
function cmpVersion(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}
function gte(a, b) {
  return cmpVersion(a, b) >= 0;
}
/**
 * 判定 node 版本是否满足 `^20.19.0 || >=22.12.0`
 *   ^20.19.0  →  >=20.19.0 且 <21.0.0
 *   >=22.12.0 →  >=22.12.0
 * 注意：21.x 不满足（既不在 ^20 区间，也没到 >=22.12）。
 */
function satisfiesNodeGate(version) {
  const v = parseVersion(version);
  if (!v) return false;
  const inCaret20 = v[0] === 20 && gte(v, [20, 19, 0]);
  const inGte22 = gte(v, [22, 12, 0]);
  return inCaret20 || inGte22;
}

// ── 只读探测 ────────────────────────────────────────────────────────────────
function probe(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', shell: process.platform === 'win32' });
  if (r.error || r.status !== 0) return null;
  const text = `${r.stdout || ''}`.trim();
  return text.length ? text : null;
}

function collectRaw(sim) {
  if (sim) return { ...sim };
  return {
    node: probe('node', ['-v']),
    npm: probe('npm', ['-v']),
    pnpm: probe('pnpm', ['-v']),
    yarn: probe('yarn', ['-v']),
    bun: probe('bun', ['-v']),
    git: probe('git', ['--version']),
  };
}

// ── 用户可见提示（规格 §7.4 原样照抄，中英各一）─────────────────────────────────
function measuredLine(raw) {
  const nodeStr = raw.node ? raw.node : '(not found)';
  const npmStr = raw.npm ? raw.npm : '(not found)';
  const gitStr = raw.git ? '(ok)' : '(not found)';
  return { nodeStr, npmStr, gitStr };
}

function nodeVisibleTemplate(raw) {
  const { nodeStr, npmStr, gitStr } = measuredLine(raw);
  return [
    '⚠️ 这台机器上没有可用的 Node.js（幻灯片技能需要 ^20.19 或 >=22.12）。',
    '   请任选一种方式安装，然后回复「已安装」，我会继续搭建工程：',
    '   · Windows: winget install OpenJS.NodeJS.LTS',
    '   · macOS:   brew install node',
    '   · Linux:   curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash && nvm install 22',
    `   已验证：node=${nodeStr}  npm=${npmStr}  git=${gitStr}`,
    '',
    '⚠️ No usable Node.js found (this skill needs ^20.19 or >=22.12).',
    '   Install one of the following, then reply "installed" and I\'ll continue:',
    '   · Windows: winget install OpenJS.NodeJS.LTS',
    '   · macOS:   brew install node',
    '   · Linux:   curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash && nvm install 22',
    `   Probed: node=${nodeStr}  npm=${npmStr}  git=${gitStr}`,
  ];
}

function pmVisibleTemplate() {
  return [
    '⚠️ 本机有 Node.js，但缺少必需的包管理器（npm 或 pnpm）。',
    '   请任选一种方式安装，然后回复「已安装」，我会继续搭建工程：',
    '   · 推荐（用户级，免提权）: corepack enable && corepack prepare pnpm@latest --activate',
    '   · 备选: npm i -g pnpm',
    '',
    '⚠️ Node.js found, but no required package manager (npm or pnpm).',
    '   Install one, then reply "installed" and I\'ll continue:',
    '   · Recommended (user-level, no sudo): corepack enable && corepack prepare pnpm@latest --activate',
    '   · Alternative: npm i -g pnpm',
  ];
}

// ── 主流程 ──────────────────────────────────────────────────────────────────
function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    process.stdout.write(
      'node detect-toolchain.mjs [--json] [--simulate ok|missing-node|old-node|no-pm|no-git]\n' +
        `gate: node ${GATE_LABEL}\n`,
    );
    return EXIT.OK;
  }

  if (args.simulate && !Object.prototype.hasOwnProperty.call(SIM, args.simulate)) {
    process.stderr.write(
      `unknown --simulate '${args.simulate}' (expected: ${Object.keys(SIM).join(' | ')})\n`,
    );
    return EXIT.MISSING_REQ;
  }

  const sim = args.simulate ? SIM[args.simulate] : null;
  const raw = collectRaw(sim);

  // node 判定
  const nodeFound = Boolean(raw.node);
  const nodeVersion = nodeFound ? String(raw.node).trim() : null;
  const nodeOk = nodeFound && satisfiesNodeGate(nodeVersion);
  const nodeReason = !nodeFound ? 'not-found' : nodeOk ? 'ok' : 'below-gate';

  // 包管理器选择：pnpm 优先（当 npm_config_user_agent 前缀含 pnpm）；npm 其次
  const ua = `${process.env.npm_config_user_agent || ''}`;
  const preferPnpm = /^pnpm|pnpm\//i.test(ua);
  const npmFound = Boolean(raw.npm);
  const pnpmFound = Boolean(raw.pnpm);
  let pm = null;
  if (preferPnpm && pnpmFound) pm = { name: 'pnpm', version: raw.pnpm, found: true };
  else if (npmFound) pm = { name: 'npm', version: raw.npm, found: true };
  else if (pnpmFound) pm = { name: 'pnpm', version: raw.pnpm, found: true };
  else pm = { name: null, version: null, found: false };

  // 可选工具（记录，不参与必需判定）
  const others = { yarn: raw.yarn || null, bun: raw.bun || null };

  // 退出码（优先级：缺 node > node 太老 > 缺包管理器 > 其余必需项）
  let code = EXIT.OK;
  if (!nodeFound) code = EXIT.MISSING_NODE;
  else if (!nodeOk) code = EXIT.OLD_NODE;
  else if (!pm.found) code = EXIT.NO_PM;
  else if (pm.found && !pm.version) code = EXIT.MISSING_REQ; // 兜底：pm 存在但版本不可解析

  // 引导文本
  let guidance = [];
  if (code === EXIT.MISSING_NODE || code === EXIT.OLD_NODE) {
    const head =
      code === EXIT.MISSING_NODE
        ? '✗ 探测结果：需要 Node.js（本机未找到），无法继续搭建工程。'
        : `✗ 探测结果：需要 Node.js ${GATE_LABEL}，本机为 ${nodeVersion}（过低），无法继续搭建工程。`;
    guidance = [head, ...nodeVisibleTemplate(raw)];
  } else if (code === EXIT.NO_PM) {
    guidance = pmVisibleTemplate();
  }

  const report = {
    ok: code === EXIT.OK,
    node: { found: nodeFound, version: nodeVersion, ok: nodeOk, reason: nodeReason, gate: GATE_LABEL },
    pm: { name: pm.name, version: pm.version, found: pm.found },
    git: { found: Boolean(raw.git), version: raw.git || null },
    others,
    platform: process.platform,
    exitCode: code,
    guidance,
  };

  if (args.json) {
    // --json：缺 node / node 太老时仍内联打印用户可见提示（规格要求），随后附 JSON
    if (guidance.length && (code === EXIT.MISSING_NODE || code === EXIT.OLD_NODE || code === EXIT.NO_PM)) {
      process.stdout.write(guidance.join('\n') + '\n\n');
    }
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else if (guidance.length) {
    process.stdout.write(guidance.join('\n') + '\n');
  } else {
    process.stdout.write(
      `✅ 工具链齐全：node=${nodeVersion}  pm=${pm.name}@${pm.version}  ` +
        `git=${raw.git ? 'ok' : '(not found, optional)'}\n`,
    );
  }

  return code;
}

process.exitCode = main();
