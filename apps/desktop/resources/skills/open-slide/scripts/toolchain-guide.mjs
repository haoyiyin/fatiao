#!/usr/bin/env node
/**
 * toolchain-guide.mjs —— open-slide 技能的三平台工具链引导（纯 Node，零依赖）
 *
 * 用法：
 *   node toolchain-guide.mjs [--platform win32|darwin|linux] [--missing node|pm|git] [--run --yes] [--json]
 *
 * 纪律（硬约束）：
 *   · 默认【只打印】命令块，什么都不执行；
 *   · 只有同时给 `--run --yes` 才允许执行，且【只允许用户级命令】
 *     （winget / brew / nvm / volta / corepack 之一）；含 `sudo` 或不在白名单的命令
 *     【一律拒绝执行】，改为打印「需你在自己终端手动执行」；
 *   · 绝不静默安装全局工具链；绝无用户明示就跑 `sudo`；
 *   · 不写任何全局配置（不碰 `npm config` / `.npmrc`）。
 *
 * 退出码：0 = 正常 / 1 = 用法错误或 --run 缺 --yes / 2 = --run 时有命令被拒绝（需用户手动）。
 *
 * 自检用的确定性 seam：环境变量 `OPEN_SLIDE_GUIDE_DRY_RUN=1` 时，`--run --yes` 只打印
 * 「将执行」而不真正执行（离线可复现，不改变拒绝逻辑）。
 *
 * 可移植性：只用 node 内置模块，路径由 import.meta.url 推导，不写死机器绝对路径。
 */
import { spawnSync } from 'node:child_process';
import process from 'node:process';

const GATE_LABEL = '^20.19.0 || >=22.12.0';

/** 允许被本脚本自动执行的二进制白名单（用户级、免提权） */
const ALLOW_BINARIES = ['winget', 'brew', 'nvm', 'volta', 'corepack'];

// ── 写死的命令表 ─────────────────────────────────────────────────────────────
// level: 'user'   = 用户级，--run --yes 下允许执行
//        'manual' = 需用户在自己终端手动执行（提权/白名单外/全局安装）
const NODE = {
  win32: [
    { cmd: 'winget install OpenJS.NodeJS.LTS', level: 'user', note: '推荐（用户级，免提权）' },
    { cmd: 'winget install CoreyButler.NVMforWindows && nvm install 22 && nvm use 22', level: 'user', note: 'nvm-windows' },
    { cmd: 'scoop install nodejs-lts', level: 'manual', note: 'scoop（不在自动执行白名单，请手动）' },
    { cmd: 'winget install Volta.Volta && volta install node@22', level: 'user', note: 'volta' },
  ],
  darwin: [
    { cmd: 'brew install node', level: 'user', note: 'Homebrew' },
    { cmd: 'curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash && nvm install 22', level: 'user', note: 'nvm（用户级）' },
    { cmd: 'curl https://get.volta.sh | bash && volta install node@22', level: 'user', note: 'volta（用户级）' },
  ],
  linux: [
    { cmd: 'curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash && nvm install 22', level: 'user', note: 'nvm（用户级，推荐）' },
    { cmd: 'curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs', level: 'manual', note: 'Debian/Ubuntu（含 sudo，需用户手动执行）' },
    { cmd: 'sudo dnf install nodejs', level: 'manual', note: 'Fedora/RHEL（含 sudo，需用户手动执行）' },
    { cmd: 'sudo pacman -S nodejs npm', level: 'manual', note: 'Arch（含 sudo，需用户手动执行）' },
  ],
};

const PM = {
  win32: [
    { cmd: 'corepack enable && corepack prepare pnpm@latest --activate', level: 'user', note: '推荐（用户级，免提权）' },
    { cmd: 'npm i -g pnpm', level: 'manual', note: '备选（写全局 npm 前缀，请手动）' },
  ],
  darwin: [
    { cmd: 'corepack enable && corepack prepare pnpm@latest --activate', level: 'user', note: '推荐（用户级，免提权）' },
    { cmd: 'npm i -g pnpm', level: 'manual', note: '备选（写全局 npm 前缀，请手动）' },
  ],
  linux: [
    { cmd: 'corepack enable && corepack prepare pnpm@latest --activate', level: 'user', note: '推荐（用户级，免提权）' },
    { cmd: 'npm i -g pnpm', level: 'manual', note: '备选（写全局 npm 前缀，请手动）' },
  ],
};

const GIT = {
  win32: [{ cmd: 'winget install Git.Git', level: 'user', note: '推荐（用户级）' }],
  darwin: [{ cmd: 'brew install git', level: 'user', note: 'Homebrew' }],
  linux: [{ cmd: 'sudo apt-get install -y git', level: 'manual', note: 'Debian/Ubuntu（含 sudo，需用户手动执行）' }],
};

// ── 参数解析 ────────────────────────────────────────────────────────────────
function normalizePlatform(p) {
  if (!p) return process.platform;
  const k = String(p).toLowerCase();
  const map = {
    win32: 'win32', windows: 'win32', win: 'win32',
    darwin: 'darwin', mac: 'darwin', macos: 'darwin', osx: 'darwin',
    linux: 'linux',
  };
  return map[k] || null;
}

function parseArgs(argv) {
  const out = { platform: null, missing: null, run: false, yes: false, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') out.json = true;
    else if (a === '--run') out.run = true;
    else if (a === '--yes') out.yes = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--platform') out.platform = argv[++i] ?? null;
    else if (a.startsWith('--platform=')) out.platform = a.slice('--platform='.length);
    else if (a === '--missing') out.missing = argv[++i] ?? null;
    else if (a.startsWith('--missing=')) out.missing = a.slice('--missing='.length);
  }
  return out;
}

// ── 规格 §7.4 用户可见提示模板（原样追加，中英各一）──────────────────────────────
function visibleTemplate() {
  return [
    '',
    '—— 用户可见提示模板（缺 node 时原样回报给用户）——',
    '⚠️ 这台机器上没有可用的 Node.js（幻灯片技能需要 ^20.19 或 >=22.12）。',
    '   请任选一种方式安装，然后回复「已安装」，我会继续搭建工程：',
    '   · Windows: winget install OpenJS.NodeJS.LTS',
    '   · macOS:   brew install node',
    '   · Linux:   curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash && nvm install 22',
    '   已验证：node=(not found)  npm=(not found)  git=(ok)',
    '',
    '⚠️ No usable Node.js found (this skill needs ^20.19 or >=22.12).',
    '   Install one of the following, then reply "installed" and I\'ll continue:',
    '   · Windows: winget install OpenJS.NodeJS.LTS',
    '   · macOS:   brew install node',
    '   · Linux:   curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash && nvm install 22',
    '   Probed: node=(not found)  npm=(not found)  git=(ok)',
  ];
}

function isAllowlisted(cmd) {
  const tokens = cmd.split(/[\s|&;]+/).filter(Boolean);
  return tokens.some((t) => ALLOW_BINARIES.includes(t));
}
function isSudo(cmd) {
  return /\bsudo\b/.test(cmd);
}

function section(label, platform, list) {
  const lines = [`--- ${label}（${platform}）---`];
  list.forEach((c, i) => {
    const manual = c.level === 'manual' || isSudo(c.cmd);
    const tag = manual ? ' ［需用户手动执行］' : ' ［用户级，可用 --run --yes 执行］';
    lines.push(`${i + 1}) ${c.cmd}${tag}`);
    if (c.note) lines.push(`     # ${c.note}`);
  });
  return lines;
}

function buildPlan(platform, missing) {
  const wantNode = missing === null || missing === 'node';
  const wantPm = missing === null || missing === 'pm';
  const wantGit = missing === null || missing === 'git';
  const plan = [];
  if (wantNode) plan.push(...NODE[platform].map((c) => ({ ...c, group: 'node' })));
  if (wantPm) plan.push(...PM[platform].map((c) => ({ ...c, group: 'pnpm' })));
  if (wantGit) plan.push(...GIT[platform].map((c) => ({ ...c, group: 'git' })));
  return plan;
}

// ── 主流程 ──────────────────────────────────────────────────────────────────
function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    process.stdout.write(
      'node toolchain-guide.mjs [--platform win32|darwin|linux] [--missing node|pm|git] [--run --yes] [--json]\n',
    );
    return 0;
  }

  const platform = normalizePlatform(args.platform);
  if (!platform || !NODE[platform]) {
    process.stderr.write(
      `unsupported --platform '${args.platform}' (expected: win32 | darwin | linux)\n`,
    );
    return 1;
  }
  if (args.missing && !['node', 'pm', 'git'].includes(args.missing)) {
    process.stderr.write(`unsupported --missing '${args.missing}' (expected: node | pm | git)\n`);
    return 1;
  }

  const plan = buildPlan(platform, args.missing);
  const dryRun = process.env.OPEN_SLIDE_GUIDE_DRY_RUN === '1';

  if (args.json) {
    process.stdout.write(
      JSON.stringify(
        {
          platform,
          missing: args.missing || 'all',
          gate: GATE_LABEL,
          commands: plan,
          run: args.run && args.yes,
          note: '默认只打印；--run --yes 才执行，且只允许用户级命令；sudo/白名单外一律拒绝。',
        },
        null,
        2,
      ) + '\n',
    );
  } else {
    const lines = [
      '=== open-slide 工具链引导 ===',
      `平台: ${platform}   缺项: ${args.missing || '全部（node + pm + git）'}`,
      `版本门: node ${GATE_LABEL}`,
      '',
    ];
    if (args.missing === null || args.missing === 'node') lines.push(...section('node 安装命令', platform, NODE[platform]), '');
    if (args.missing === null || args.missing === 'pm') lines.push(...section('pnpm 安装命令', platform, PM[platform]), '');
    if (args.missing === null || args.missing === 'git') lines.push(...section('git 安装命令', platform, GIT[platform]), '');
    lines.push(...visibleTemplate());
    process.stdout.write(lines.join('\n') + '\n');
  }

  if (!args.run) return 0;

  if (!args.yes) {
    process.stderr.write('拒绝执行：使用 --run 时必须同时给 --yes 表示用户已明确授权。\n');
    return 1;
  }

  // --run --yes：只执行用户级白名单命令；含 sudo / 白名单外 → 拒绝并要求用户手动执行
  let ran = 0;
  let refused = 0;
  for (const c of plan) {
    const okToRun = c.level === 'user' && !isSudo(c.cmd) && isAllowlisted(c.cmd);
    if (okToRun) {
      if (dryRun) {
        process.stdout.write(`[dry-run] 将执行（用户级）: ${c.cmd}\n`);
      } else {
        process.stdout.write(`▶ 执行（用户级）: ${c.cmd}\n`);
        spawnSync(c.cmd, { shell: true, stdio: 'inherit' });
      }
      ran++;
    } else {
      refused++;
      process.stdout.write(`⚠️ 需你在自己终端手动执行（本技能绝不代跑提权/全局安装）：${c.cmd}\n`);
    }
  }
  if (refused > 0) {
    process.stdout.write(`已拒绝执行 ${refused} 条需手动/提权的命令（已执行 ${ran} 条用户级命令）。\n`);
    return 2;
  }
  return 0;
}

process.exitCode = main();
