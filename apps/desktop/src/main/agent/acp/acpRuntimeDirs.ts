import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { lstat, readdir, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// ---------------------------------------------------------------------------
// 1. Gateway-free Gemini dir (--gemini-dir)
// ---------------------------------------------------------------------------

export function isAppGatewayEnabled(homeDir: string): boolean {
  const configPath = join(homeDir, '.gemini', 'config', 'config.json');
  let raw: string;
  try {
    raw = readFileSync(configPath, 'utf8');
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) return false;
    // Fail safe: an unreadable gateway config must not break ACP startup.
    return true;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    const gateway =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>).gateway
        : undefined;
    const enabled =
      gateway && typeof gateway === 'object' && !Array.isArray(gateway)
        ? (gateway as Record<string, unknown>).enabled
        : undefined;
    return enabled === true;
  } catch {
    return true;
  }
}

const AGY_TOKEN_FILENAMES = new Set(['antigravity-oauth-token', 'antigravity-oauth-token-unified']);

function isErrnoCode(err: unknown, code: string): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === code);
}

function mkdirPrivate(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Best effort on filesystems / platforms without POSIX modes.
  }
}

function removeSyncSafe(target: string): void {
  try {
    rmSync(target, { recursive: true, force: true });
  } catch {
    // Best effort cleanup of a stale link/entry.
  }
}

function linkMirrorEntrySync(
  source: string,
  dest: string,
  isDir: boolean,
  platform: NodeJS.Platform,
  tokenFile: boolean
): boolean {
  removeSyncSafe(dest);
  try {
    if (isDir) {
      symlinkSync(source, dest, platform === 'win32' ? 'junction' : 'dir');
    } else {
      symlinkSync(source, dest, 'file');
    }
    return true;
  } catch {
    if (platform === 'win32' && !isDir) {
      if (tokenFile) return false;
      try {
        copyFileSync(source, dest);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
}

export function prepareGatewayFreeGeminiDir(
  sourceGeminiDir: string,
  stateRoot: string,
  opts?: { platform?: NodeJS.Platform }
): string | null {
  if (!sourceGeminiDir) return null;
  const platform = opts?.platform ?? process.platform;
  const sourceRoot = resolve(sourceGeminiDir);
  let sourceEntries;
  try {
    sourceEntries = readdirSync(sourceRoot, { withFileTypes: true });
  } catch {
    return null;
  }
  if (sourceEntries.length === 0) return null;

  const dir = join(stateRoot, 'acp-gemini-own');
  const configDir = join(dir, 'config');
  const sourceConfigDir = join(sourceRoot, 'config');

  try {
    mkdirPrivate(dir);
    mkdirPrivate(configDir);

    // Top-level entries (except config/, which gets filtered config.json).
    for (const entry of sourceEntries) {
      if (entry.name === 'config') continue;
      const src = join(sourceRoot, entry.name);
      const dst = join(dir, entry.name);
      const ok = linkMirrorEntrySync(
        src,
        dst,
        entry.isDirectory(),
        platform,
        AGY_TOKEN_FILENAMES.has(entry.name)
      );
      if (!ok) return null;
    }

    // Remove stale top-level entries whose source disappeared.
    const sourceNames = new Set(sourceEntries.map((entry) => entry.name));
    for (const existing of readdirSync(dir)) {
      if (existing === 'config') continue;
      if (!sourceNames.has(existing)) removeSyncSafe(join(dir, existing));
    }

    // Config directory entries (except config/config.json, rewritten below).
    let sourceConfigEntries: import('node:fs').Dirent[] = [];
    try {
      sourceConfigEntries = readdirSync(sourceConfigDir, { withFileTypes: true });
    } catch {
      sourceConfigEntries = [];
    }
    for (const entry of sourceConfigEntries) {
      if (entry.name === 'config.json') continue;
      const src = join(sourceConfigDir, entry.name);
      const dst = join(configDir, entry.name);
      const ok = linkMirrorEntrySync(
        src,
        dst,
        entry.isDirectory(),
        platform,
        AGY_TOKEN_FILENAMES.has(entry.name)
      );
      if (!ok) return null;
    }

    const sourceConfigNames = new Set(sourceConfigEntries.map((entry) => entry.name));
    for (const existing of readdirSync(configDir)) {
      if (existing === 'config.json') continue;
      if (!sourceConfigNames.has(existing)) removeSyncSafe(join(configDir, existing));
    }

    // Atomically write filtered config.json without gateway/models overrides.
    let filtered: Record<string, unknown> = {};
    try {
      const rawConfig = readFileSync(join(sourceConfigDir, 'config.json'), 'utf8');
      const parsed = JSON.parse(rawConfig) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const copy: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (key === 'gateway' || key === 'models') continue;
          copy[key] = value;
        }
        filtered = copy;
      }
    } catch {
      filtered = {};
    }
    const configDest = join(configDir, 'config.json');
    const tmpPath = join(configDir, `.config.json.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
    try {
      writeFileSync(tmpPath, `${JSON.stringify(filtered)}\n`, { mode: 0o600 });
      renameSync(tmpPath, configDest);
      try {
        chmodSync(configDest, 0o600);
      } catch {
        // Best effort.
      }
    } catch {
      removeSyncSafe(tmpPath);
      return null;
    }

    return dir;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 2. Lightweight usage-only Gemini dir
// ---------------------------------------------------------------------------

export const USAGE_ONLY_AGY_FILES = [
  'antigravity-oauth-token',
  'antigravity-oauth-token-unified',
  'antigravity-oauth-token-unified-session',
  'settings.json',
  'installation_id',
  'jetski_state.pbtxt'
] as const;

export function prepareUsageOnlyGeminiDir(
  sourceGeminiDir: string,
  stateRoot: string,
  opts?: { platform?: NodeJS.Platform }
): string | null {
  if (!sourceGeminiDir) return null;
  const platform = opts?.platform ?? process.platform;
  const sourceRoot = resolve(sourceGeminiDir);
  const id = createHash('sha256').update(sourceRoot).digest('hex').slice(0, 16);
  const rootDir = join(stateRoot, 'acp-usage-dir', id);
  const agyDir = join(rootDir, 'antigravity-cli');
  const sourceAgyDir = join(sourceRoot, 'antigravity-cli');

  try {
    mkdirPrivate(rootDir);
    mkdirPrivate(agyDir);

    // Link the full config/ directory or remove a stale link when absent.
    const sourceConfig = join(sourceRoot, 'config');
    const destConfig = join(rootDir, 'config');
    if (existsSync(sourceConfig)) {
      removeSyncSafe(destConfig);
      try {
        symlinkSync(sourceConfig, destConfig, platform === 'win32' ? 'junction' : 'dir');
      } catch {
        return null;
      }
    } else {
      removeSyncSafe(destConfig);
    }

    for (const name of USAGE_ONLY_AGY_FILES) {
      const src = join(sourceAgyDir, name);
      const dst = join(agyDir, name);
      if (!existsSync(src)) {
        // A signed-out token must never leave a stale link/file behind.
        removeSyncSafe(dst);
        continue;
      }
      removeSyncSafe(dst);
      try {
        symlinkSync(src, dst, 'file');
      } catch {
        if (platform === 'win32') {
          if (AGY_TOKEN_FILENAMES.has(name)) return null;
          try {
            copyFileSync(src, dst);
          } catch {
            return null;
          }
        } else {
          return null;
        }
      }
    }

    return rootDir;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 3. Linux zombie-aware process liveness
// ---------------------------------------------------------------------------

export function isLinuxZombiePid(
  pid: number,
  opts?: { procRoot?: string; readFile?: (filePath: string) => string }
): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const procRoot = opts?.procRoot ?? '/proc';
  const readFileFn = opts?.readFile ?? ((filePath: string) => readFileSync(filePath, 'utf8'));
  let line: string;
  try {
    line = readFileFn(join(procRoot, String(pid), 'stat'));
  } catch {
    return false;
  }
  if (typeof line !== 'string') return false;
  const closeIdx = line.lastIndexOf(')');
  if (closeIdx < 0) return false;
  // Format: "<pid> (<comm>) <state> ..." with comm possibly containing spaces/parens.
  const state = line[closeIdx + 2];
  if (line[closeIdx + 1] !== ' ' || typeof state !== 'string') return false;
  return state === 'Z' || state === 'X';
}

export function isProcessAlive(
  pid: number,
  opts?: {
    platform?: NodeJS.Platform;
    kill?: (pid: number, sig: number) => void;
    procRoot?: string;
    readFile?: (filePath: string) => string;
  }
): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const killFn = opts?.kill ?? ((targetPid: number, sig: number) => process.kill(targetPid, sig));
  const platform = opts?.platform ?? process.platform;
  let alive = false;
  try {
    killFn(pid, 0);
    alive = true;
  } catch (err) {
    alive = isErrnoCode(err, 'EPERM');
  }
  if (!alive) return false;
  if (platform === 'linux') {
    if (isLinuxZombiePid(pid, { procRoot: opts?.procRoot, readFile: opts?.readFile })) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// 4. Per-spawn isolated temp dir (_MEI* cleanup & isolation)
// ---------------------------------------------------------------------------

export const DEFAULT_AGY_TMP_SUBDIR = 'acp-rt-tmp';

const activeAgyTempDirs = new Set<string>();
let exitHookRegistered = false;

function ensureAgyTempExitHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.on('exit', () => {
    for (const dir of activeAgyTempDirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best effort synchronous cleanup on process exit.
      }
    }
    activeAgyTempDirs.clear();
  });
}

export function allocateAgyTempDir(baseTmpDir?: string): string | null {
  const root = join(baseTmpDir || tmpdir(), DEFAULT_AGY_TMP_SUBDIR);
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const dir = join(root, `p-${process.pid}-${randomBytes(8).toString('hex')}`);
    mkdirSync(dir, { mode: 0o700 });
    activeAgyTempDirs.add(dir);
    ensureAgyTempExitHook();
    return dir;
  } catch {
    return null;
  }
}

const TRANSIENT_RM_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

export async function removeAgyTempDir(
  dir: string | null | undefined,
  opts?: { attempts?: number; baseDelayMs?: number }
): Promise<void> {
  if (!dir) return;
  activeAgyTempDirs.delete(dir);
  const attempts = Math.max(1, opts?.attempts ?? 4);
  const baseDelayMs = opts?.baseDelayMs ?? 150;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      const transient = Boolean(
        err && typeof err === 'object' && TRANSIENT_RM_CODES.has(String((err as { code?: unknown }).code))
      );
      if (!transient || attempt >= attempts) return;
      await sleep(baseDelayMs * attempt);
    }
  }
}

export async function sweepStaleAgyTempDirs(
  baseTmpDir?: string,
  opts?: {
    isAlive?: (pid: number) => boolean;
    minAgeMs?: number;
    nowMs?: number;
  }
): Promise<number> {
  const root = join(baseTmpDir || tmpdir(), DEFAULT_AGY_TMP_SUBDIR);
  const isAlive = opts?.isAlive ?? ((pid: number) => isProcessAlive(pid));
  const minAgeMs = opts?.minAgeMs ?? 5000;
  const nowMs = opts?.nowMs ?? Date.now();
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const fullPath = join(root, entry.name);
    const pidMatch = /^p-(\d+)-/.exec(entry.name);
    if (pidMatch) {
      const pid = Number(pidMatch[1]);
      if (pid === process.pid) continue;
      let alive = false;
      try {
        alive = isAlive(pid);
      } catch {
        alive = true;
      }
      if (alive) continue;
    } else {
      try {
        const info = await lstat(fullPath);
        const mtimeMs = info.mtimeMs;
        if (nowMs - mtimeMs < minAgeMs) continue;
      } catch {
        continue;
      }
    }
    try {
      await rm(fullPath, { recursive: true, force: true });
      removed++;
    } catch {
      // Ignore individual removal failures.
    }
  }
  return removed;
}

// ---------------------------------------------------------------------------
// 5. Stored agy sign-in inspector (read-only, zero raw token exposure)
// ---------------------------------------------------------------------------

export const AGY_SIGNIN_NEAR_EXPIRY_MS = 2 * 60_000;
export const AGY_SIGNIN_RENEW_DUE_MS = 15 * 60_000;
export const AGY_SIGNIN_CACHE_TTL_MS = 30_000;

export type StoredAgySignIn =
  | {
      state: 'present';
      fp: string;
      canRenew: boolean;
      expiresAt: number;
      expired: boolean;
      nearExpiry: boolean;
      renewDue: boolean;
      unified: boolean;
    }
  | { state: 'missing' }
  | { state: 'unknown' };

export type BackgroundQuotaSignInVerdict =
  | { action: 'allow' }
  | { action: 'skip_expired'; reason: string }
  | { action: 'defer_renewal'; reason: string };

export type StoredAgyExecFileFn = (
  file: string,
  args: string[],
  execOpts: Record<string, unknown>
) => Promise<{ code: number; stdout: string }>;

export function parseStoredAgySignIn(
  raw: string,
  opts?: { nowMs?: number; unified?: boolean }
): StoredAgySignIn {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  const fp = createHash('sha256').update(trimmed).digest('hex').slice(0, 32);

  let decoded = trimmed;
  if (decoded.startsWith('go-keyring-base64:')) {
    decoded = Buffer.from(decoded.slice('go-keyring-base64:'.length), 'base64').toString('utf8');
  } else if (decoded.startsWith('go-keyring-encoded:')) {
    decoded = Buffer.from(decoded.slice('go-keyring-encoded:'.length), 'hex').toString('utf8');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    return { state: 'unknown' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { state: 'unknown' };
  const record = parsed as Record<string, unknown>;

  if (typeof record.api_key === 'string' && record.api_key.length > 0) {
    // API key auth does not depend on Google OAuth token expiry.
    return { state: 'unknown' };
  }

  const token = record.token;
  if (!token || typeof token !== 'object' || Array.isArray(token)) return { state: 'unknown' };
  const tokenRecord = token as Record<string, unknown>;

  const canRenew =
    typeof tokenRecord.refresh_token === 'string' && tokenRecord.refresh_token.length > 0;
  const hasAccess =
    typeof tokenRecord.access_token === 'string' && tokenRecord.access_token.length > 0;
  if (!canRenew && !hasAccess) return { state: 'missing' };

  let expiresAt = 0;
  if (typeof tokenRecord.expiry === 'string') {
    const parsedExpiry = Date.parse(tokenRecord.expiry);
    if (Number.isFinite(parsedExpiry) && parsedExpiry > 0) expiresAt = parsedExpiry;
  }
  const nowMs = opts?.nowMs ?? Date.now();
  const expired = expiresAt > 0 && nowMs >= expiresAt;
  const nearExpiry = expiresAt > 0 && nowMs + AGY_SIGNIN_NEAR_EXPIRY_MS >= expiresAt;
  const renewDue = expiresAt > 0 && nowMs + AGY_SIGNIN_RENEW_DUE_MS >= expiresAt;

  return {
    state: 'present',
    fp,
    canRenew,
    expiresAt,
    expired,
    nearExpiry,
    renewDue,
    unified: Boolean(opts?.unified)
  };
}

const storedSignInCache = new Map<string, { value: StoredAgySignIn; at: number }>();
const deadAgySignInFps = new Set<string>();

function defaultExecFileFn(
  file: string,
  args: string[],
  execOpts: Record<string, unknown>
): Promise<{ code: number; stdout: string }> {
  return new Promise((resolveExec) => {
    execFile(file, args, { ...execOpts, encoding: 'utf8' }, (err, stdout) => {
      if (err) {
        const rawCode = (err as { code?: unknown }).code;
        const code = typeof rawCode === 'number' ? rawCode : 1;
        resolveExec({ code, stdout: typeof stdout === 'string' ? stdout : String(stdout ?? '') });
        return;
      }
      resolveExec({
        code: 0,
        stdout: typeof stdout === 'string' ? stdout : String(stdout ?? '')
      });
    });
  });
}

function quotePsSingle(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function buildWinCredReadScript(account: string): string {
  const targetWithService = quotePsSingle(`gemini:${account}`);
  const targetPlain = quotePsSingle(account);
  return [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'using System.Runtime.InteropServices.ComTypes;',
    'public static class FatiaoCredReader {',
    '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
    '  public struct CREDENTIAL {',
    '    public int Flags;',
    '    public int Type;',
    '    public string TargetName;',
    '    public string Comment;',
    '    public FILETIME LastWritten;',
    '    public int CredentialBlobSize;',
    '    public IntPtr CredentialBlob;',
    '    public int Persist;',
    '    public int AttributeCount;',
    '    public IntPtr Attributes;',
    '    public string TargetAlias;',
    '    public string UserName;',
    '  }',
    '  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    '  public static extern bool CredRead(string target, int type, int flags, out IntPtr credPtr);',
    '  [DllImport("advapi32.dll", SetLastError = true)]',
    '  public static extern void CredFree(IntPtr buffer);',
    '  public static byte[] Read(string target) {',
    '    IntPtr ptr;',
    '    if (!CredRead(target, 1, 0, out ptr)) return null;',
    '    try {',
    '      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));',
    '      byte[] bytes = new byte[c.CredentialBlobSize];',
    '      if (c.CredentialBlobSize > 0) Marshal.Copy(c.CredentialBlob, bytes, 0, c.CredentialBlobSize);',
    '      return bytes;',
    '    } finally { CredFree(ptr); }',
    '  }',
    '}',
    '"@',
    `$targets = @(${targetWithService}, ${targetPlain})`,
    'foreach ($t in $targets) {',
    '  $bytes = [FatiaoCredReader]::Read($t)',
    '  if ($bytes -ne $null) {',
    '    $out = [Console]::OpenStandardOutput()',
    '    if ($bytes.Length -gt 0) { $out.Write($bytes, 0, $bytes.Length) }',
    '    $out.Flush()',
    '    exit 0',
    '  }',
    '}',
    'exit 44'
  ].join('\n');
}

async function readUncached(
  opts: {
    agyDataDir?: string;
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    nowMs?: number;
    execFileFn?: StoredAgyExecFileFn;
  },
  platform: NodeJS.Platform,
  homeDir: string
): Promise<StoredAgySignIn> {
  // Step A: token files (all platforms).
  const candidateDirs: string[] = [];
  if (opts.agyDataDir) candidateDirs.push(opts.agyDataDir);
  const defaultAgyDir = join(homeDir, '.gemini', 'antigravity-cli');
  if (!candidateDirs.includes(defaultAgyDir)) candidateDirs.push(defaultAgyDir);

  let hadUnreadable = false;
  for (const dir of candidateDirs) {
    const hasUnifiedSession = existsSync(join(dir, 'antigravity-oauth-token-unified-session'));
    const order: Array<{ name: string; unified: boolean }> = hasUnifiedSession
      ? [
          { name: 'antigravity-oauth-token-unified', unified: true },
          { name: 'antigravity-oauth-token', unified: false }
        ]
      : [
          { name: 'antigravity-oauth-token', unified: false },
          { name: 'antigravity-oauth-token-unified', unified: true }
        ];
    for (const { name, unified } of order) {
      const filePath = join(dir, name);
      let content: string;
      try {
        content = readFileSync(filePath, 'utf8');
      } catch (err) {
        if (isErrnoCode(err, 'ENOENT')) continue;
        hadUnreadable = true;
        continue;
      }
      return parseStoredAgySignIn(content, { nowMs: opts.nowMs, unified });
    }
  }
  if (hadUnreadable) return { state: 'unknown' };

  // Step B: read-only OS keyring fallback when no token file exists.
  if (platform !== 'darwin' && platform !== 'win32') {
    // Never falsely report missing on Linux/other: credentials may be in a
    // desktop keyring we cannot inspect without side effects.
    return { state: 'unknown' };
  }

  const execFileFn = opts.execFileFn ?? defaultExecFileFn;
  const unifiedSessionFlag = join(homeDir, '.gemini', 'antigravity-unified-session');
  const accounts = existsSync(unifiedSessionFlag)
    ? ['antigravity-unified', 'antigravity']
    : ['antigravity', 'antigravity-unified'];

  if (platform === 'darwin') {
    for (const account of accounts) {
      let res: { code: number; stdout: string };
      try {
        res = await execFileFn(
          '/usr/bin/security',
          ['find-generic-password', '-s', 'gemini', '-a', account, '-w'],
          { timeout: 5000 }
        );
      } catch {
        return { state: 'unknown' };
      }
      const code = res?.code;
      if (code === 0) {
        return parseStoredAgySignIn(String(res.stdout ?? ''), {
          nowMs: opts.nowMs,
          unified: account === 'antigravity-unified'
        });
      }
      if (code !== 44) return { state: 'unknown' };
    }
    return { state: 'missing' };
  }

  // platform === 'win32'
  for (const account of accounts) {
    let res: { code: number; stdout: string };
    try {
      res = await execFileFn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', buildWinCredReadScript(account)],
        { timeout: 5000, windowsHide: true }
      );
    } catch {
      return { state: 'unknown' };
    }
    const code = res?.code;
    const stdout = String(res?.stdout ?? '');
    if (code === 0) {
      if (stdout.length === 0) return { state: 'unknown' };
      return parseStoredAgySignIn(stdout, {
        nowMs: opts.nowMs,
        unified: account === 'antigravity-unified'
      });
    }
    if (code !== 44) return { state: 'unknown' };
  }
  return { state: 'missing' };
}

export async function readStoredAgySignIn(opts?: {
  agyDataDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  nowMs?: number;
  fresh?: boolean;
  execFileFn?: StoredAgyExecFileFn;
}): Promise<StoredAgySignIn> {
  const options = opts ?? {};
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? homedir();
  const cacheKey = `${platform}\u0000${options.agyDataDir ?? ''}\u0000${homeDir}`;

  if (!options.fresh) {
    const cached = storedSignInCache.get(cacheKey);
    if (cached && Date.now() - cached.at < AGY_SIGNIN_CACHE_TTL_MS) return cached.value;
  }

  let result: StoredAgySignIn;
  try {
    result = await readUncached(
      {
        agyDataDir: options.agyDataDir,
        homeDir: options.homeDir,
        env: options.env,
        platform: options.platform,
        nowMs: options.nowMs,
        execFileFn: options.execFileFn
      },
      platform,
      homeDir
    );
  } catch {
    result = { state: 'unknown' };
  }

  storedSignInCache.set(cacheKey, { value: result, at: Date.now() });
  return result;
}

export function markAgySignInDead(fp: string | null | undefined): void {
  if (typeof fp !== 'string') return;
  const normalized = fp.trim();
  if (!normalized) return;
  deadAgySignInFps.add(normalized);
}

export function isAgySignInDead(
  signIn: StoredAgySignIn | string | null | undefined
): boolean {
  if (!signIn) return false;
  if (typeof signIn === 'string') return deadAgySignInFps.has(signIn.trim());
  if (signIn.state !== 'present') return false;
  return deadAgySignInFps.has(signIn.fp);
}

export function clearDeadAgySignIns(): void {
  deadAgySignInFps.clear();
}

export function clearStoredSignInCache(): void {
  storedSignInCache.clear();
}

export function evaluateBackgroundQuotaSignIn(
  signIn: StoredAgySignIn
): BackgroundQuotaSignInVerdict {
  if (signIn.state === 'missing') {
    return { action: 'skip_expired', reason: 'no_stored_signin' };
  }
  if (signIn.state === 'unknown') return { action: 'allow' };
  if (isAgySignInDead(signIn)) return { action: 'skip_expired', reason: 'dead_signin' };
  if (signIn.expired && !signIn.canRenew) {
    return { action: 'skip_expired', reason: 'expired_no_refresh' };
  }
  if (signIn.nearExpiry) {
    return { action: 'defer_renewal', reason: 'near_expiry_renewal' };
  }
  return { action: 'allow' };
}

