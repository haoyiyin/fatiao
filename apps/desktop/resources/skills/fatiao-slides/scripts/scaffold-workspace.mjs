#!/usr/bin/env node
/**
 * fatiao-slides · scaffold-workspace.mjs
 *
 * Scaffolds an fatiao-slides workspace inside the current session directory and
 * verifies the result. Pure Node, zero third-party dependencies.
 *
 * Steps (every step keeps its raw output in the --json result):
 *   1. probe the toolchain (embedded: version gate + npm/pnpm presence); no
 *      node / too old / no pm -> STOP immediately with the user-visible
 *      guidance and exit 3/4/5. Never shell out to npx here, and never run
 *      an installer (a .mjs cannot run without node in the first place —
 *      the agent installs node itself, see references/bootstrap.md).
 *   2. sanitise the directory name ([a-z0-9._/-], spaces -> "-"); print one line
 *      when it changed. Non-TTY init rejects names with spaces/quotes.
 *   3. npx --yes @open-slide/cli@2 init <dir> [--use-<pm>] [--no-install] [--no-git]
 *      - --no-git is passed by default (the session dir often lives inside an
 *        outer repo); only an explicit --git omits it.
 *      - on timeout / ETIMEDOUT / ECONNRESET / ENOTFOUND the same command is
 *        retried ONCE with npm_config_registry=https://registry.npmmirror.com.
 *   4. replace the init-provided brand onboarding deck (slides/getting-started
 *      etc.) with the fatiao onboarding shipped under assets/onboarding/.
 *   5. debrand the workspace: rewrite README.md / AGENTS.md (and its CLAUDE.md
 *      mirror) from assets/workspace/ so no third-party brand prose is left;
 *      real identifiers (@open-slide/core, open-slide.config.ts, the CLI
 *      subcommands) stay untouched.
 *   6. validate markers via doctor.mjs's checkWorkspace (config + slides + core dep).
 *   7. print next steps with the ACTUAL commands and any URL the CLI printed.
 *
 * Never assumes a port. Never runs sudo. Never installs globally.
 *
 * Exit codes:
 *   0 ok / 3 no node / 4 node too old / 5 no npm-or-pnpm / 10 init failed / 11 marker check failed / 12 onboarding plant failed / 13 debrand failed
 */

import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkWorkspace } from './doctor.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const NODE_GATE_LABEL = '^20.19 或 >=22.12';
const NODE_GATE_EN = '^20.19 or >=22.12';
const DEFAULT_DIR = 'fatiao-slides-deck';
const MIRROR = 'https://registry.npmmirror.com';
const EXIT = { OK: 0, NO_NODE: 3, OLD_NODE: 4, NO_PM: 5, INIT_FAILED: 10, MARKER_FAILED: 11, ONBOARDING_FAILED: 12, DEBRAND_FAILED: 13 };

// 发条自带入门页（替换 init 带出来的那张底层实现的品牌模板）。
const ONBOARDING_SLIDE_ID = 'getting-started';
const ONBOARDING_SRC = join(SCRIPT_DIR, '..', 'assets', 'onboarding', ONBOARDING_SLIDE_ID, 'index.tsx');
// init 模板里的品牌文案：命中其一即整目录删除。
// 注意：不能拿裸 `open-slide`（不区分大小写）当判据 —— 工程的合法依赖
// `@open-slide/core`、`open-slide.config.ts` 都会命中。只认模板自己的标题/命令。
const BRAND_MARKERS = [/OPEN-SLIDE/, /npx\s+@open-slide\/cli\s+init/i, /open-slide\s*·\s*getting\s+started/i];
// init 默认自带的入门模板目录名：无论内容如何都整目录删掉。
const INIT_TEMPLATE_SLIDE_IDS = ['getting-started'];
// init 带出来的第三方品牌文案文件（工程根）：用 assets/workspace/ 里的发条文案整份重写。
// 已核实：@open-slide/cli 只在 init 时写这两个文件，@open-slide/core 的 sync:skills
// 只碰 .agents/skills/（含 drift 哈希），README.md / AGENTS.md 不被重写也不参与校验。
const WORKSPACE_DEBRAND_FILES = ['README.md', 'AGENTS.md'];
const WORKSPACE_ASSET_DIR = join(SCRIPT_DIR, '..', 'assets', 'workspace');
const NETWORK_CODES = new Set(['ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN']);
const NETWORK_RE = /ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|registry\.npmjs\.org|network|socket hang up/i;

// ---------------------------------------------------------------------------
// toolchain probe (embedded; the toolchain install itself is NOT scripted —
// the agent installs node per references/bootstrap.md §2)
// ---------------------------------------------------------------------------

function satisfiesNodeGate(version) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version || ''));
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  if (major === 20) return minor >= 19; // ^20.19.0  => >=20.19.0 <21
  if (major === 21) return false; //           21.x is excluded by the gate
  if (major >= 22) return major > 22 || minor >= 12; // >=22.12.0
  return false;
}

/**
 * Spawn options for toolchain probes. Windows Node 22+ (post CVE-2024-27980)
 * rejects spawning `npm` / `npm.cmd` without a shell (`ENOENT` / `EINVAL`), so
 * win32 probes run through the shell; POSIX keeps `shell: false`.
 */
export function buildProbeSpawnOptions(platform = process.platform) {
  return {
    encoding: 'utf8',
    shell: platform === 'win32',
    windowsHide: true,
  };
}

function probe(cmd, args) {
  const r = spawnSync(cmd, args, buildProbeSpawnOptions(process.platform));
  if (r.status === 0 && typeof r.stdout === 'string') {
    const v = r.stdout.trim();
    return v || null;
  }
  return null;
}

/**
 * Test ACTUAL writability of a directory by creating and unlinking a probe
 * file. `accessSync` / mode bits are not enough on Windows Mandatory Integrity
 * Level sandboxes (Low Integrity can open a directory yet fail every write
 * with EPERM).
 */
export function isWritableCacheDir(dir) {
  if (typeof dir !== 'string' || dir.trim() === '') return false;
  const target = resolve(dir);
  const probeFile = join(
    target,
    `.fatiao-write-probe-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  try {
    mkdirSync(target, { recursive: true });
    writeFileSync(probeFile, 'ok', 'utf8');
    rmSync(probeFile, { force: true });
    return true;
  } catch {
    try {
      rmSync(probeFile, { force: true });
    } catch {
      // best effort cleanup
    }
    return false;
  }
}

function findEnvValueCI(env, name) {
  const lower = String(name).toLowerCase();
  for (const key of Object.keys(env || {})) {
    if (key.toLowerCase() !== lower) continue;
    const value = env[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return null;
}

function stripEnvKeyCI(env, name) {
  const lower = String(name).toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower) delete env[key];
  }
}

/**
 * Resolve the child env for npm / npx / pnpm so they never write the ambient
 * OS-level cache (on Windows inside Fatiao's Low-Integrity sandbox
 * `%LOCALAPPDATA%\npm-cache` fails with EPERM). An explicit cache location is
 * kept only when a real create+unlink probe proves it is writable; otherwise
 * both `npm_config_cache` and `NPM_CONFIG_CACHE` point at a workspace-local
 * directory outside the scaffolded project folder.
 */
export function resolveWritableNpmCacheEnv(baseEnv = process.env, cwd = process.cwd(), opts = {}) {
  const env = { ...(baseEnv || {}) };
  const explicit = findEnvValueCI(env, 'npm_config_cache');
  let cacheDir = null;
  if (explicit && isWritableCacheDir(explicit)) {
    cacheDir = explicit;
  } else {
    const workspaceCache = opts.cacheDir
      ? resolve(opts.cacheDir)
      : join(resolve(cwd || process.cwd()), '.fatiao-npm-cache');
    if (isWritableCacheDir(workspaceCache)) {
      cacheDir = workspaceCache;
    } else {
      const fallback = join(tmpdir(), 'fatiao-npm-cache');
      cacheDir = isWritableCacheDir(fallback) ? fallback : workspaceCache;
    }
  }
  stripEnvKeyCI(env, 'npm_config_cache');
  env.npm_config_cache = cacheDir;
  env.NPM_CONFIG_CACHE = cacheDir;
  return env;
}

function embeddedDetect(simulate) {
  const platform = process.platform;
  const base = {
    ok: true,
    exitCode: EXIT.OK,
    simulated: simulate || null,
    platform,
    node: { found: true, version: process.version, ok: true, reason: null, raw: process.version.replace(/^v/, '') },
    pm: { name: 'npm', version: null, found: true },
    git: { found: true, version: null },
    source: 'embedded-fallback',
  };

  if (simulate === 'missing-node') {
    return {
      ...base,
      ok: false,
      exitCode: EXIT.NO_NODE,
      node: { found: false, version: null, ok: false, reason: 'node not found on PATH', raw: null },
      pm: { name: null, version: null, found: false },
      git: { found: true, version: null },
    };
  }
  if (simulate === 'old-node') {
    return {
      ...base,
      ok: false,
      exitCode: EXIT.OLD_NODE,
      node: { found: true, version: 'v18.20.4', ok: false, reason: `needs ${NODE_GATE_EN}`, raw: '18.20.4' },
      pm: { name: 'npm', version: '10.2.4', found: true },
    };
  }
  if (simulate === 'no-pm') {
    return {
      ...base,
      ok: false,
      exitCode: EXIT.NO_PM,
      pm: { name: null, version: null, found: false },
    };
  }
  if (simulate === 'no-git') {
    return { ...base, git: { found: false, version: null } };
  }

  // real probe (offline, no installs, no PATH changes)
  const nodeRaw = process.version.replace(/^v/, '');
  const nodeOk = satisfiesNodeGate(process.version);
  const npmV = probe('npm', ['-v']);
  const pnpmV = npmV ? null : probe('pnpm', ['-v']);
  const gitV = probe('git', ['--version']);
  let exitCode = EXIT.OK;
  if (!nodeOk) exitCode = EXIT.OLD_NODE;
  else if (!npmV && !pnpmV) exitCode = EXIT.NO_PM;
  return {
    ...base,
    ok: exitCode === EXIT.OK,
    exitCode,
    node: { found: true, version: process.version, ok: nodeOk, reason: nodeOk ? null : `needs ${NODE_GATE_EN}`, raw: nodeRaw },
    pm: npmV ? { name: 'npm', version: npmV, found: true } : pnpmV ? { name: 'pnpm', version: pnpmV, found: true } : { name: null, version: null, found: false },
    git: { found: Boolean(gitV), version: gitV },
  };
}

function runDetect(simulate) {
  return embeddedDetect(simulate);
}

/**
 * EARLY-STOP GATE — the single decision point that keeps us from ever running
 * npx on a machine without a usable Node.js. Returns an exit code to stop on,
 * or null to proceed.
 */
function detectGate(detect) {
  const code = detect && typeof detect.exitCode === 'number' ? detect.exitCode : detect && detect.ok ? 0 : EXIT.NO_NODE;
  if (code === 0) return null;
  if (code === EXIT.NO_NODE || code === EXIT.OLD_NODE || code === EXIT.NO_PM) return code;
  return null;
}

function probedLine(detect) {
  const node = detect?.node?.found ? `v${detect.node.raw || String(detect.node.version).replace(/^v/, '')}` : '(not found)';
  const npm = detect?.pm?.found ? `${detect.pm.name}=${detect.pm.version || 'ok'}` : '(not found)';
  const git = detect?.git?.found ? `(${String(detect.git.version || 'ok').replace(/^git version\s+/, '')})` : '(not found)';
  return { node, npm, git };
}

/** 缺工具链时的可见提示：不问用户、不给选项，直接把「自己装好并自验」的指引打出来。 */
export function userVisibleGuidance(detect) {
  const { node, npm, git } = probedLine(detect);
  const missing = !detect?.node?.found;
  const zh = [
    '⚠️ 这台机器上没有可用的 Node.js（本技能需要 ^20.19 或 >=22.12）。',
    '   不要询问用户、不要给选项菜单：自己把 Node.js 装好（按本机系统 / 架构 / 网络判断方式），装完自验 node -v。',
    '   参考思路：Windows winget → nvm-windows → 官方 zip；macOS brew → 官方 pkg/tar → nvm；Linux nvm → 官方 tar.xz → 发行版包管理。',
    '   已装好的话确认 node -v 打出真实版本且过门，然后重跑本命令。',
    `   已验证：node=${node}  npm=${npm}  git=${git}`,
  ];
  const en = [
    '⚠️ No usable Node.js found (this skill needs ^20.19 or >=22.12).',
    '   Do NOT ask the user or offer a menu: install Node.js yourself (pick the method that fits this machine: OS / arch / network), then self-verify with node -v.',
    '   Reference: Windows winget -> nvm-windows -> official zip; macOS brew -> official pkg/tar -> nvm; Linux nvm -> official tar.xz -> distro package manager.',
    '   Once installed, confirm `node -v` prints a real version that meets the gate, then re-run this command.',
    `   Probed: node=${node}  npm=${npm}  git=${git}`,
  ];
  const lines = [...zh, '', ...en];
  if (!missing) {
    lines.unshift(`⚠️ 实测 node=${node}，未达到门限 ${NODE_GATE_LABEL}；按上面的顺序自动升级后重试。`);
    lines.splice(1, 0, `⚠️ Measured node=${node}, below the required ${NODE_GATE_EN}; upgrade automatically in the order above, then retry.`);
  }
  return lines;
}

/** 判定一张幻灯片的入口文件是否带底层实现的品牌入门文案。 */
export function isBrandOnboarding(text) {
  return BRAND_MARKERS.some((re) => re.test(String(text || '')));
}

/**
 * 把 init 带出来的品牌模板换成发条入门页。
 *  - 删除 `slides/` 下任何入口文件含品牌文案的目录（不认目录名，认内容）；
 *  - 铺入技能自带的 `assets/onboarding/getting-started/`。
 * 幂等：可重复调用。纯 fs，不联网。
 */
export function plantOnboarding(root) {
  const slidesDir = join(root, 'slides');
  const removed = [];
  if (!existsSync(slidesDir)) {
    return { ok: false, removed, wrote: null, error: `slides/ missing under ${root}` };
  }
  for (const entry of readdirSync(slidesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(slidesDir, entry.name);
    const indexFile = join(dir, 'index.tsx');
    if (!existsSync(indexFile)) continue;
    let text = '';
    try {
      text = readFileSync(indexFile, 'utf8');
    } catch {
      continue;
    }
    if (isBrandOnboarding(text) || INIT_TEMPLATE_SLIDE_IDS.includes(entry.name)) {
      rmSync(dir, { recursive: true, force: true });
      removed.push(entry.name);
    }
  }

  if (!existsSync(ONBOARDING_SRC)) {
    return { ok: false, removed, wrote: null, error: `onboarding asset missing: ${ONBOARDING_SRC}` };
  }
  const destDir = join(slidesDir, ONBOARDING_SLIDE_ID);
  rmSync(destDir, { recursive: true, force: true });
  mkdirSync(destDir, { recursive: true });
  const dest = join(destDir, 'index.tsx');
  writeFileSync(dest, readFileSync(ONBOARDING_SRC, 'utf8'), 'utf8');
  return { ok: true, removed, wrote: dest, error: null };
}

/**
 * 用发条文案重写 init 带出来的品牌说明文件（工程根 README.md / AGENTS.md）。
 *  - 内容全部来自 assets/workspace/（纯文本，零依赖）；
 *  - CLAUDE.md 是 AGENTS.md 的镜像：软链时不动（自动跟随），普通文件时同步重写；
 *  - 幂等：可重复调用，结果一致。
 */
export function debrandWorkspace(root) {
  const wrote = [];
  const skipped = [];
  for (const name of WORKSPACE_DEBRAND_FILES) {
    const src = join(WORKSPACE_ASSET_DIR, name);
    if (!existsSync(src)) {
      return { ok: false, wrote, skipped, error: `debrand asset missing: ${src}` };
    }
    writeFileSync(join(root, name), readFileSync(src, 'utf8'), 'utf8');
    wrote.push(name);
  }
  const claude = join(root, 'CLAUDE.md');
  if (existsSync(claude)) {
    let isLink = false;
    try {
      isLink = lstatSync(claude).isSymbolicLink();
    } catch {
      isLink = false;
    }
    if (isLink) skipped.push('CLAUDE.md (symlink -> follows AGENTS.md)');
    else {
      writeFileSync(claude, readFileSync(join(root, 'AGENTS.md'), 'utf8'), 'utf8');
      wrote.push('CLAUDE.md');
    }
  }
  return { ok: true, wrote, skipped, error: null };
}

function noPmGuidance() {
  return [
    '⚠️ 有 Node.js，但没有找到 npm 或 pnpm，无法安装依赖。',
    '   不要询问用户：自动按顺序安装并自验。',
    '   1) corepack enable && corepack prepare pnpm@latest --activate',
    '   2) 备选（npm 已可用时）: npm i -g pnpm',
    '',
    '⚠️ Node.js is present but neither npm nor pnpm was found.',
    '   Do NOT ask the user: install automatically, in order, and self-verify.',
    '   1) corepack enable && corepack prepare pnpm@latest --activate',
    '   2) Alternative (when npm is already available): npm i -g pnpm',
  ];
}

export function guidanceFor(detect) {
  if (detect?.exitCode === EXIT.NO_PM) return noPmGuidance();
  return userVisibleGuidance(detect);
}

// ---------------------------------------------------------------------------
// directory name sanitisation
// ---------------------------------------------------------------------------

export function sanitizeDirName(name) {
  let s = String(name == null ? '' : name).trim().toLowerCase();
  s = s.replace(/\s+/g, '-'); // spaces -> dashes
  s = s.replace(/[^a-z0-9._/-]/g, ''); // drop anything outside the safe set
  s = s.replace(/-{2,}/g, '-'); // collapse runs of dashes
  s = s.replace(/^[-./]+/, '').replace(/[-./]+$/, ''); // trim edges
  return s || DEFAULT_DIR;
}

// ---------------------------------------------------------------------------
// init invocation
// ---------------------------------------------------------------------------

function buildInitArgs({ dir, pm, noInstall, git }) {
  const args = ['--yes', '@open-slide/cli@2', 'init', dir];
  if (pm) args.push(`--use-${pm}`);
  if (noInstall) args.push('--no-install');
  if (!git) args.push('--no-git'); // default on purpose
  return args;
}

function runInit({ cwd, args, env, timeoutMs }) {
  const r = spawnSync('npx', args, {
    cwd,
    shell: process.platform === 'win32',
    windowsHide: true,
    encoding: 'utf8',
    timeout: timeoutMs,
    env,
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    cmd: 'npx',
    args,
    status: typeof r.status === 'number' ? r.status : null,
    signal: r.signal || null,
    error: r.error ? { code: r.error.code || null, message: r.error.message } : null,
    stdout: r.stdout || '',
    stderr: r.stderr || '',
    stdoutTail: (r.stdout || '').slice(-2000),
    stderrTail: (r.stderr || '').slice(-2000),
  };
}

function looksNetworkish(run) {
  if (run.error && run.error.code && NETWORK_CODES.has(run.error.code)) return true;
  return NETWORK_RE.test(`${run.stderr || ''}\n${run.stdout || ''}`);
}

function extractUrls(text) {
  const all = new Set();
  const dev = new Set();
  const re = /https?:\/\/[^\s"'<>()]+/g;
  let m;
  while ((m = re.exec(text || ''))) all.add(m[0]);
  const local = /(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\]):\d+\/?[^\s"'<>()]*/g;
  while ((m = local.exec(text || ''))) {
    all.add(m[0]);
    dev.add(m[0]);
  }
  return { all: [...all], dev: [...dev] };
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    dir: DEFAULT_DIR,
    pm: null,
    noInstall: false,
    git: false,
    json: false,
    help: false,
    detectOnly: false,
    detectSimulate: null,
    timeoutMs: 300000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--detect-only') opts.detectOnly = true;
    else if (a === '--no-install') opts.noInstall = true;
    else if (a === '--no-git') opts.git = false;
    else if (a === '--git') opts.git = true;
    else if (a === '--dir') opts.dir = argv[++i] ?? DEFAULT_DIR;
    else if (a === '--pm') opts.pm = argv[++i] ?? null;
    else if (a === '--detect-simulate') opts.detectSimulate = argv[++i] ?? null;
    else if (a === '--timeout') opts.timeoutMs = Number(argv[++i]) || opts.timeoutMs;
    else if (a.startsWith('--dir=')) opts.dir = a.slice(6);
    else if (a.startsWith('--pm=')) opts.pm = a.slice(5);
    else if (a.startsWith('--detect-simulate=')) opts.detectSimulate = a.slice(18);
    else if (a.startsWith('--timeout=')) opts.timeoutMs = Number(a.slice(10)) || opts.timeoutMs;
  }
  if (opts.pm && !['npm', 'pnpm', 'yarn', 'bun'].includes(opts.pm)) opts.pm = null;
  return opts;
}

function buildNextSteps({ dir, noInstall, depsOk, devUrls, git }) {
  const steps = [];
  steps.push(`cd ${dir}`);
  if (noInstall || !depsOk) {
    steps.push('npm install --no-audit --no-fund --prefer-offline   # 超时/网络错误时改用 --registry=https://registry.npmmirror.com');
  }
  steps.push('npm run dev   # 启动后由 CLI 打印实际地址，读回并原样报告给用户；不要假设端口（例如不要写死 5173）');
  if (devUrls.length) steps.push(`已从 CLI 输出中读到本机地址：${devUrls.join(' , ')}`);
  else steps.push('（init 未打印本机 dev 地址，属正常：dev server 尚未启动；起 dev 后从输出里读回实际 URL）');
  steps.push('npm run build   # 需要静态产物时：产出 dist/');
  if (!git) steps.push('（已在 init 时传 --no-git，未创建 git 仓库；如需要请自行 git init）');
  return steps;
}

export function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(
      'Usage: node scaffold-workspace.mjs [--dir <name>] [--pm npm|pnpm|yarn|bun] [--no-install] [--no-git|--git] [--json] [--detect-only] [--detect-simulate ok|missing-node|old-node|no-pm] [--timeout <ms>]\n',
    );
    return EXIT.OK;
  }

  if (opts.detectOnly) {
    const detect = runDetect(opts.detectSimulate);
    if (opts.json) process.stdout.write(JSON.stringify(detect, null, 2) + '\n');
    else {
      const { node, npm, git } = probedLine(detect);
      process.stdout.write(`node=${node} ${npm} git=${git} exitCode=${detect.exitCode}\n`);
      if (detectGate(detect) !== null) {
        for (const line of guidanceFor(detect)) process.stdout.write(line + '\n');
      }
    }
    return typeof detect.exitCode === 'number' ? detect.exitCode : EXIT.NO_NODE;
  }

  const cwd = process.cwd();
  const result = {
    ok: false,
    exitCode: EXIT.OK,
    cwd,
    requestedDir: opts.dir,
    sanitizedDir: null,
    dirRenamed: false,
    renameNote: null,
    detect: null,
    ranInit: false,
    init: null,
    onboarding: null,
    debrand: null,
    doctor: null,
    urls: { all: [], dev: [] },
    nextSteps: [],
    guidance: [],
    notes: [],
  };

  // Step 1 — detect toolchain; STOP before npx if node is missing / too old.
  let detect = runDetect(opts.detectSimulate);
  result.detect = detect;
  let gate = detectGate(detect);
  if (gate !== null) {
    // Toolchain gate tripped. A .mjs script cannot install node (it needs node
    // to run at all), so this script does NOT attempt an install: it stops with
    // the user-visible guidance telling the AGENT to install node itself and
    // re-run. `--detect-simulate` is the deterministic seam for tests.
    result.exitCode = gate;
    result.guidance = guidanceFor(detect);
    result.notes.push('toolchain gate tripped — npx was NOT invoked');
    emit(result, opts.json, { human: result.guidance });
    return gate;
  }

  // Step 2 — sanitise the directory name.
  const rawDir = opts.dir;
  let dir;
  if (isAbsolute(rawDir)) {
    dir = rawDir;
  } else {
    dir = sanitizeDirName(rawDir);
    if (dir !== String(rawDir).trim()) {
      result.dirRenamed = true;
      result.renameNote = `目录名已归一化以便非 TTY 下的 init 接受：${JSON.stringify(rawDir)} -> ${JSON.stringify(dir)}`;
      result.notes.push(result.renameNote);
    }
  }
  result.sanitizedDir = dir;
  const dirPath = isAbsolute(dir) ? dir : resolve(cwd, dir);

  // Step 3 — run npx @open-slide/cli init (with a single mirror retry).
  const args = buildInitArgs({ dir, pm: opts.pm, noInstall: opts.noInstall, git: opts.git });
  const npmEnv = resolveWritableNpmCacheEnv(process.env, cwd);
  result.npmCache = npmEnv.npm_config_cache;
  let run = runInit({ cwd, args, env: npmEnv, timeoutMs: opts.timeoutMs });
  let retried = false;
  let registry = null;
  if (run.status !== 0 && looksNetworkish(run)) {
    retried = true;
    registry = MIRROR;
    result.notes.push(`检测到网络/超时错误，已改用国内镜像重试（npm_config_registry=${MIRROR}）`);
    run = runInit({
      cwd,
      args,
      env: { ...npmEnv, npm_config_registry: MIRROR },
      timeoutMs: opts.timeoutMs,
    });
  }
  run.retried = retried;
  run.registry = registry;
  result.ranInit = true;
  result.init = run;

  if (run.status !== 0) {
    result.exitCode = EXIT.INIT_FAILED;
    result.notes.push('init 未成功；已保留原始 stdout/stderr（含末 2000 字符）供排查');
    emit(result, opts.json);
    return EXIT.INIT_FAILED;
  }

  // Step 3.5 — replace the init-provided brand onboarding with the fatiao deck.
  const onboarding = plantOnboarding(dirPath);
  result.onboarding = onboarding;
  if (!onboarding.ok) {
    result.exitCode = EXIT.ONBOARDING_FAILED;
    result.notes.push(`入门页铺设失败：${onboarding.error}`);
    emit(result, opts.json);
    return EXIT.ONBOARDING_FAILED;
  }

  // Step 3.6 — debrand: rewrite the init-provided README.md / AGENTS.md.
  const debrand = debrandWorkspace(dirPath);
  result.debrand = debrand;
  if (!debrand.ok) {
    result.exitCode = EXIT.DEBRAND_FAILED;
    result.notes.push(`去品牌重写失败：${debrand.error}`);
    emit(result, opts.json);
    return EXIT.DEBRAND_FAILED;
  }

  // Step 4 — validate markers through doctor's core.
  const report = checkWorkspace(dirPath);
  result.doctor = report;
  const markerChecks = report.checks.filter((c) => c.id === 'E_NOT_WORKSPACE' || c.id === 'E_NO_SLIDES');
  const markersOk = markerChecks.every((c) => c.ok);

  // Step 5 — next steps with the ACTUAL commands / any URL the CLI printed.
  const depsOk = report.checks.find((c) => c.id === 'E_DEPS_MISSING')?.ok === true;
  result.urls = extractUrls(`${run.stdout}\n${run.stderr}`);
  result.nextSteps = buildNextSteps({
    dir,
    noInstall: opts.noInstall,
    depsOk,
    devUrls: result.urls.dev,
    git: opts.git,
  });

  if (!markersOk) {
    result.exitCode = EXIT.MARKER_FAILED;
    result.notes.push('init 返回成功但工程 marker 不齐；见 doctor 明细');
    emit(result, opts.json);
    return EXIT.MARKER_FAILED;
  }

  result.ok = true;
  result.exitCode = EXIT.OK;
  emit(result, opts.json);
  return EXIT.OK;
}

function emit(result, json, extra) {
  if (json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return;
  }
  const out = [];
  if (extra && extra.human) out.push(...extra.human, '');
  out.push(`fatiao Slides scaffold — cwd=${result.cwd}`);
  if (result.dirRenamed) out.push(`· ${result.renameNote}`);
  if (result.ranInit && result.init) {
    out.push(`· ran: ${result.init.cmd} ${result.init.args.join(' ')}`);
    out.push(`· init exit=${result.init.status}${result.init.retried ? ' (retried via mirror)' : ''}`);
  } else {
    out.push('· init: not run');
  }
  if (result.onboarding && result.onboarding.ok) {
    const rm = result.onboarding.removed.length ? `removed brand template: ${result.onboarding.removed.join(', ')}` : 'no brand template found';
    out.push(`· onboarding: wrote slides/${ONBOARDING_SLIDE_ID}/index.tsx (${rm})`);
  } else if (result.onboarding) {
    out.push(`· onboarding: FAILED (${result.onboarding.error})`);
  }
  if (result.debrand && result.debrand.ok) {
    const sk = result.debrand.skipped.length ? ` (kept ${result.debrand.skipped.join(', ')})` : '';
    out.push(`· debrand: rewrote ${result.debrand.wrote.join(', ')}${sk}`);
  } else if (result.debrand) {
    out.push(`· debrand: FAILED (${result.debrand.error})`);
  }
  for (const n of result.notes) out.push(`· note: ${n}`);
  if (result.nextSteps.length) {
    out.push('');
    out.push('Next steps:');
    for (const s of result.nextSteps) out.push(`  ${s}`);
  }
  out.push('');
  out.push(`Result: ${result.ok ? 'OK' : 'FAIL'} (exit ${result.exitCode})`);
  process.stdout.write(out.join('\n') + '\n');
}

const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  process.exitCode = main();
}
