#!/usr/bin/env node
/**
 * toolchain-guide.mjs —— fatiao Slides 技能的三平台工具链自动安装器（纯 Node，零依赖）
 *
 * 纪律（用户定版）：
 *   · 缺 node / npm|pnpm / git 时**自动按顺序安装**，直到可用；
 *   · **不问用户**、**不给选项菜单**、**不写「装好后回复我」**、**不「暂不装稍后继续」**；
 *   · 用户级优先（winget / brew / nvm / 官方 tar/zip 到用户目录），系统包管理只在用户级方式
 *     都失败后作为最后一种尝试；
 *   · 每种方式装完**立即自验**（node -v / npm -v / git --version），没到门限就换下一种；
 *   · 全部方式失败才打印「报错原文 + 最后可手动执行的命令」（兜底，不是选项菜单）。
 *
 * 用法：
 *   node toolchain-guide.mjs [--platform win32|darwin|linux] [--missing node|pm|git|all]
 *                            [--install] [--dry-run] [--json] [--simulate-missing node,pm,git] [--help]
 *
 * 默认（不带 --install）：只打印按顺序自动安装的计划。
 * --install：执行计划；每种方式装完自验，直到 node（+pm）可用或全部失败。
 * --dry-run（或环境变量 SLIDES_TOOLCHAIN_DRY_RUN=1）：--install 只打印将执行的命令，不真正执行（离线自检用）。
 * --simulate-missing（自检 seam）：假装 node/pm/git 缺失，与 --dry-run 配合做确定性断言。
 *
 * 退出码：0 = node 与 pm 都可用 / 3 = node 仍不可用 / 5 = node 可用但 pm 仍缺 / 1 = 用法错误。
 *
 * 可移植性：只用 node 内置模块，路径由 import.meta.url / os.homedir() 推导，不写死机器绝对路径。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

const GATE_LABEL = '^20.19.0 || >=22.12.0';
const NODE_DIST_VERSION = '22.12.0';

const EXIT = { OK: 0, USAGE: 1, NO_NODE: 3, NO_PM: 5 };

// ── 自验 ────────────────────────────────────────────────────────────────────

function parseVersion(input) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(input || '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function satisfiesNodeGate(version) {
  const v = parseVersion(version);
  if (!v) return false;
  const inCaret20 = v[0] === 20 && (v[1] > 19 || (v[1] === 19 && v[2] >= 0));
  const inGte22 = v[0] > 22 || (v[0] === 22 && v[1] >= 12);
  return inCaret20 || inGte22;
}

function probe(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', shell: process.platform === 'win32' });
  if (r.error || r.status !== 0) return null;
  const text = `${r.stdout || ''}`.trim();
  return text.length ? text : null;
}

/** 常见安装位置（PATH 未刷新时也能找到刚装好的 node）。 */
/** 常见安装位置里的 node 二进制（PATH 未刷新时也能找到刚装好的 node）。 */
function nodeCandidates() {
  const out = [];
  if (process.platform === 'win32') {
    const bases = [
      process.env.ProgramFiles && join(process.env.ProgramFiles, 'nodejs'),
      process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs', 'nodejs'),
      process.env.APPDATA && join(process.env.APPDATA, 'nvm'),
    ].filter(Boolean);
    for (const b of bases) out.push(join(b, 'node.exe'));
  } else {
    out.push('/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node');
    const nvm = join(homedir(), '.nvm', 'versions', 'node');
    if (existsSync(nvm)) {
      try {
        for (const d of readdirSync(nvm)) out.push(join(nvm, d, 'bin', 'node'));
      } catch {
        /* ignore */
      }
    }
  }
  const parent = join(homedir(), '.local', 'share', 'fatiao-slides', 'node');
  if (existsSync(parent)) {
    try {
      for (const d of readdirSync(parent)) {
        out.push(join(parent, d, process.platform === 'win32' ? 'node.exe' : join('bin', 'node')));
      }
    } catch {
      /* ignore */
    }
  }
  return out;
}

/** 找到可用的 node 并把它所在目录前置到本进程 PATH（后续 npm/npx 立即可用）。 */
function ensureNodeOnPath() {
  const onPath = probe('node', ['-v']);
  if (onPath) return onPath;
  for (const bin of nodeCandidates()) {
    if (!existsSync(bin)) continue;
    const r = spawnSync(bin, ['-v'], { encoding: 'utf8' });
    if (r.status === 0) {
      process.env.PATH = `${dirname(bin)}${sep}${process.env.PATH || ''}`;
      return `${r.stdout || ''}`.trim();
    }
  }
  return null;
}

function nodeVersion() {
  return ensureNodeOnPath();
}

function pmAvailable() {
  return Boolean(probe('npm', ['-v']) || probe('pnpm', ['-v']));
}

function gitAvailable() {
  return Boolean(probe('git', ['--version']));
}

// ── 安装计划 ────────────────────────────────────────────────────────────────

/** 官方 tar/zip 解压到用户目录（kind:'portable'）由脚本内实现。 */
const NODE = {
  win32: [
    { id: 'winget', kind: 'exec', cmd: 'winget install --id OpenJS.NodeJS.LTS -e --silent --accept-source-agreements --accept-package-agreements', note: 'winget（用户级；非交互可能 Access is denied，失败自动换下一种）' },
    { id: 'nvm-windows', kind: 'exec', cmd: 'winget install --id CoreyButler.NVMforWindows -e --silent --accept-source-agreements --accept-package-agreements', then: ['nvm install 22', 'nvm use 22'], note: 'nvm-windows' },
    { id: 'portable-zip', kind: 'portable', note: `官方 zip 解压到用户目录并设 PATH（node v${NODE_DIST_VERSION}）` },
  ],
  darwin: [
    { id: 'brew', kind: 'exec', cmd: 'brew install node', note: 'Homebrew' },
    { id: 'portable-tar', kind: 'portable', note: `官方 tar.gz 解压到用户目录并设 PATH（node v${NODE_DIST_VERSION}）` },
    { id: 'nvm', kind: 'exec', cmd: 'curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash', then: ['export NVM_DIR="$HOME/.nvm"', '. "$NVM_DIR/nvm.sh"', 'nvm install 22'], note: 'nvm（用户级）' },
    { id: 'official-pkg', kind: 'exec', cmd: `curl -fL -o /tmp/node.pkg https://nodejs.org/dist/v${NODE_DIST_VERSION}/node-v${NODE_DIST_VERSION}.pkg && installer -pkg /tmp/node.pkg -target CurrentUserHomeDirectory`, note: '官方 pkg（装到当前用户目录，无需提权）' },
  ],
  linux: [
    { id: 'nvm', kind: 'exec', cmd: 'curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash', then: ['export NVM_DIR="$HOME/.nvm"', '. "$NVM_DIR/nvm.sh"', 'nvm install 22'], note: 'nvm（用户级，推荐）' },
    { id: 'portable-tar', kind: 'portable', note: `官方 tar.xz 解压到用户目录并设 PATH（node v${NODE_DIST_VERSION}）` },
    { id: 'apt', kind: 'exec', cmd: 'apt-get install -y nodejs npm', note: 'Debian/Ubuntu 包管理（用户级方式都失败时才用）' },
    { id: 'dnf', kind: 'exec', cmd: 'dnf install -y nodejs npm', note: 'Fedora/RHEL 包管理' },
    { id: 'pacman', kind: 'exec', cmd: 'pacman -S --noconfirm nodejs npm', note: 'Arch 包管理' },
  ],
};

const PM = {
  win32: [
    { id: 'corepack', kind: 'exec', cmd: 'corepack enable && corepack prepare pnpm@latest --activate', note: 'corepack（用户级，免提权）' },
    { id: 'npm-global', kind: 'exec', cmd: 'npm i -g pnpm', note: '备选：npm 全局装 pnpm' },
  ],
  darwin: [
    { id: 'corepack', kind: 'exec', cmd: 'corepack enable && corepack prepare pnpm@latest --activate', note: 'corepack（用户级，免提权）' },
    { id: 'npm-global', kind: 'exec', cmd: 'npm i -g pnpm', note: '备选：npm 全局装 pnpm' },
  ],
  linux: [
    { id: 'corepack', kind: 'exec', cmd: 'corepack enable && corepack prepare pnpm@latest --activate', note: 'corepack（用户级，免提权）' },
    { id: 'npm-global', kind: 'exec', cmd: 'npm i -g pnpm', note: '备选：npm 全局装 pnpm' },
  ],
};

const GIT = {
  win32: [{ id: 'winget-git', kind: 'exec', cmd: 'winget install --id Git.Git -e --silent --accept-source-agreements --accept-package-agreements', note: 'winget（用户级）' }],
  darwin: [{ id: 'brew-git', kind: 'exec', cmd: 'brew install git', note: 'Homebrew' }],
  linux: [
    { id: 'apt-git', kind: 'exec', cmd: 'apt-get install -y git', note: 'Debian/Ubuntu 包管理' },
    { id: 'dnf-git', kind: 'exec', cmd: 'dnf install -y git', note: 'Fedora/RHEL 包管理' },
  ],
};

// ── 便携安装（官方 tar/zip → 用户目录 + PATH） ──────────────────────────────

function distTag(platform, arch) {
  const a = arch === 'arm64' ? 'arm64' : arch === 'x64' ? 'x64' : 'x64';
  if (platform === 'win32') return `win-${a}`;
  if (platform === 'darwin') return `darwin-${a}`;
  return `linux-${a}`;
}

export function portablePlan(platform = process.platform, arch = process.arch, version = NODE_DIST_VERSION) {
  const tag = distTag(platform, arch);
  const ext = platform === 'win32' ? 'zip' : platform === 'darwin' ? 'tar.gz' : 'tar.xz';
  const file = `node-v${version}-${tag}.${ext}`;
  const url = `https://nodejs.org/dist/v${version}/${file}`;
  const parent = join(homedir(), '.local', 'share', 'fatiao-slides', 'node');
  const extractDir = join(parent, `node-v${version}-${tag}`);
  return { tag, file, url, parent, extractDir, tarball: join(tmpdir(), file) };
}

function runShell(cmd, dry) {
  if (dry) {
    process.stdout.write(`   [dry-run] ${cmd}\n`);
    return 0;
  }
  process.stdout.write(`   $ ${cmd}\n`);
  const r = spawnSync(cmd, { shell: true, stdio: 'inherit' });
  return typeof r.status === 'number' ? r.status : 1;
}

async function download(url, dest, dry) {
  if (dry) {
    process.stdout.write(`   [dry-run] 下载 ${url} -> ${dest}\n`);
    return true;
  }
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    writeFileSync(dest, buf);
    process.stdout.write(`   · 已下载 ${dest} (${buf.length} bytes)\n`);
    return true;
  } catch (e) {
    process.stdout.write(`   · 下载失败：${e.message}\n`);
    return false;
  }
}

async function runPortable(platform, dry) {
  const p = portablePlan(platform);
  if (!(await download(p.url, p.tarball, dry))) return false;
  mkdirSync(p.parent, { recursive: true });
  const flags = platform === 'win32' ? '-xf' : p.file.endsWith('.tar.xz') ? '-xJf' : '-xzf';
  const cmd = `tar ${flags} ${JSON.stringify(p.tarball)} -C ${JSON.stringify(p.parent)}`;
  if (runShell(cmd, dry) !== 0) return false;
  const bin = platform === 'win32' ? p.extractDir : join(p.extractDir, 'bin');
  if (!dry && !existsSync(bin)) return false;
  // 当前进程 PATH 前置，后续自验立即生效
  process.env.PATH = `${bin}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH || ''}`;
  const exportLine =
    platform === 'win32'
      ? `set PATH=${bin};%PATH%`
      : `export PATH="${bin}:$PATH"`;
  process.stdout.write(`   · 已解压到 ${p.extractDir}\n   · 本会话启用：${exportLine}\n   · 永久生效请把这行加进你的 shell 配置（Windows 用户环境变量 / ~/.zshrc / ~/.bashrc）\n`);
  return true;
}

// ── 计划与执行 ──────────────────────────────────────────────────────────────

function normalizePlatform(p) {
  if (!p) return process.platform;
  const k = String(p).toLowerCase();
  return { win32: 'win32', windows: 'win32', win: 'win32', darwin: 'darwin', mac: 'darwin', macos: 'darwin', osx: 'darwin', linux: 'linux' }[k] || null;
}

function stepsFor(platform, missing) {
  const steps = [];
  if (missing === 'all' || missing === 'node') steps.push(...NODE[platform].map((s) => ({ ...s, group: 'node' })));
  if (missing === 'all' || missing === 'pm') steps.push(...PM[platform].map((s) => ({ ...s, group: 'pm' })));
  if (missing === 'all' || missing === 'git') steps.push(...GIT[platform].map((s) => ({ ...s, group: 'git' })));
  return steps;
}

function parseArgs(argv) {
  const out = { platform: null, missing: 'all', install: false, dry: process.env.SLIDES_TOOLCHAIN_DRY_RUN === '1', json: false, help: false, simulateMissing: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--install') out.install = true;
    else if (a === '--dry-run') out.dry = true;
    else if (a === '--json') out.json = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--platform') out.platform = argv[++i] ?? null;
    else if (a.startsWith('--platform=')) out.platform = a.slice('--platform='.length);
    else if (a === '--missing') out.missing = argv[++i] ?? 'all';
    else if (a.startsWith('--missing=')) out.missing = a.slice('--missing='.length);
    else if (a === '--simulate-missing') out.simulateMissing = argv[++i] ?? null;
    else if (a.startsWith('--simulate-missing=')) out.simulateMissing = a.slice('--simulate-missing='.length);
  }
  return out;
}

function printPlan(platform, missing, steps) {
  const lines = [
    '=== fatiao Slides 工具链自动安装计划（不要询问用户；按顺序装，装完自验）===',
    `平台: ${platform}   缺项: ${missing}`,
    `版本门: node ${GATE_LABEL}`,
    '',
  ];
  for (const [group, label] of [['node', 'node'], ['pm', 'npm/pnpm'], ['git', 'git']]) {
    const list = steps.filter((s) => s.group === group);
    if (!list.length) continue;
    lines.push(`--- ${label} ---`);
    list.forEach((s, i) => {
      const head = s.kind === 'portable' ? `[便携下载] ${s.note}` : s.cmd;
      lines.push(`${i + 1}) ${head}`);
      if (s.then) lines.push(`     then: ${s.then.join(' ; ')}`);
    });
    lines.push('');
  }
  lines.push('每种方式装完立即自验：node -v / npm -v / git --version；没到门限就换下一种。');
  lines.push('执行本计划：node scripts/toolchain-guide.mjs --install（自动、自验、不问用户）。');
  lines.push('全部自动方式失败后，才把「报错原文 + 最后可手动执行的命令」给用户（兜底，不是选项菜单）。');
  process.stdout.write(lines.join('\n') + '\n');
}

async function install(platform, missing, dry, forced = new Set()) {
  const ran = [];
  const failed = [];
  const wantNode = missing === 'all' || missing === 'node';
  const wantPm = missing === 'all' || missing === 'pm';
  const wantGit = missing === 'all' || missing === 'git';
  const pmOk = () => !forced.has('pm') && pmAvailable();
  const gitOk = () => !forced.has('git') && gitAvailable();

  if (wantNode && (forced.has('node') || !satisfiesNodeGate(nodeVersion()))) {
    for (const s of NODE[platform]) {
      process.stdout.write(`▶ node：${s.note}\n`);
      let ok = false;
      if (s.kind === 'portable') ok = await runPortable(platform, dry);
      else {
        ok = runShell(s.cmd, dry) === 0;
        if (ok && s.then) for (const t of s.then) ok = runShell(t, dry) === 0 && ok;
      }
      ran.push(s.id);
      const v = dry ? '(dry-run)' : nodeVersion();
      if (!dry && !forced.has('node') && satisfiesNodeGate(v)) {
        process.stdout.write(`✅ node 自验通过：${v}\n`);
        break;
      }
      process.stdout.write(`… 该方式未使 node 达标${v ? `（实测 ${v}）` : ''}，换下一种\n`);
      failed.push(s.id);
    }
    if (!dry && !forced.has('node') && !satisfiesNodeGate(nodeVersion())) {
      process.stdout.write('✗ 所有自动 node 安装方式都未成功。以下命令可在你自己的终端手动执行：\n');
      for (const s of NODE[platform]) process.stdout.write(`   · ${s.kind === 'portable' ? s.note : s.cmd}\n`);
      return EXIT.NO_NODE;
    }
  } else if (wantNode) {
    process.stdout.write(`✅ node 已达标：${nodeVersion()}\n`);
  }

  if (wantPm && !pmOk()) {
    for (const s of PM[platform]) {
      process.stdout.write(`▶ npm/pnpm：${s.note}\n`);
      runShell(s.cmd, dry);
      ran.push(s.id);
      if (!dry && !forced.has('pm') && pmAvailable()) {
        process.stdout.write('✅ 包管理器自验通过\n');
        break;
      }
      failed.push(s.id);
    }
    if (!dry && !forced.has('pm') && !pmAvailable()) {
      process.stdout.write('✗ 自动安装包管理器失败。可手动尝试：\n');
      for (const s of PM[platform]) process.stdout.write(`   · ${s.cmd}\n`);
      return EXIT.NO_PM;
    }
  } else if (wantPm) {
    process.stdout.write('✅ 包管理器已可用\n');
  }

  if (wantGit && !gitOk()) {
    for (const s of GIT[platform]) {
      process.stdout.write(`▶ git（可选，缺失不阻塞）：${s.note}\n`);
      runShell(s.cmd, dry);
      ran.push(s.id);
      if (!dry && !forced.has('git') && gitAvailable()) break;
      failed.push(s.id);
    }
    if (!dry && !forced.has('git') && !gitAvailable()) process.stdout.write('… git 仍不可用（可选，不阻塞继续）\n');
  }

  return EXIT.OK;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(
      'node toolchain-guide.mjs [--platform win32|darwin|linux] [--missing node|pm|git|all] [--install] [--dry-run] [--json] [--simulate-missing node,pm,git]\n' +
        `gate: node ${GATE_LABEL}\n` +
        'default: print the ordered auto-install plan; --install: execute it (self-verifying).\n',
    );
    return EXIT.OK;
  }
  const platform = normalizePlatform(args.platform);
  if (!platform || !NODE[platform]) {
    process.stderr.write(`unsupported --platform '${args.platform}' (expected: win32 | darwin | linux)\n`);
    return EXIT.USAGE;
  }
  if (!['node', 'pm', 'git', 'all'].includes(args.missing)) {
    process.stderr.write(`unsupported --missing '${args.missing}' (expected: node | pm | git | all)\n`);
    return EXIT.USAGE;
  }

  const steps = stepsFor(platform, args.missing);

  if (args.json) {
    process.stdout.write(JSON.stringify({ platform, missing: args.missing, gate: GATE_LABEL, steps, node: nodeVersion(), git: gitAvailable(), pm: pmAvailable() }, null, 2) + '\n');
  } else {
    printPlan(platform, args.missing, steps);
  }

  if (!args.install) return EXIT.OK;
  const forced = new Set((args.simulateMissing || '').split(',').map((s) => s.trim()).filter(Boolean));
  process.stdout.write('\n=== 开始自动安装（不问用户、不给选项菜单）===\n');
  const code = await install(platform, args.missing, args.dry, forced);
  return code;
}

const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  main().then((code) => {
    process.exitCode = code;
  });
}
