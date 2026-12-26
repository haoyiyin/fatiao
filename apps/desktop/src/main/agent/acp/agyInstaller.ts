import { compareSemver, MIN_AGY_VERSION } from '../oauth/providers/antigravityUsage.js';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { AGY_DISABLE_AUTO_UPDATE_ENV, withAgyAutoUpdateDisabled } from './acpClient.js';

export const DEFAULT_AGY_MANIFEST_BASE_URL = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app';
export const DEFAULT_AGY_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_AGY_UPDATE_INITIAL_DELAY_MS = 60_000;
export type AgyInstallStage = 'checking' | 'downloading' | 'verifying' | 'extracting' | 'ready';
export type AgyBinaryResolution = { path: string; version: string; source: 'override' | 'managed' | 'system' };
export type ResolveAgyOptions = {
  dataRoot: string;
  agyPath?: string;
  minVersion?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  spawnFn?: typeof spawn;
  signal?: AbortSignal;
};
export type EnsureAgyInstalledOptions = ResolveAgyOptions & {
  arch?: string;
  isMusl?: boolean;
  manifestBaseUrl?: string;
  fetchFn?: typeof globalThis.fetch;
  onProgress?: (stage: AgyInstallStage, message: string) => void;
  extractTarGz?: (archivePath: string, destDir: string) => Promise<void>;
};
export type ManagedAgyUpdateResult =
  | { status: 'updated'; fromVersion: string | null; toVersion: string; path: string }
  | { status: 'up_to_date'; version: string; path: string }
  | { status: 'skipped'; reason: 'disabled' | 'not_managed' | 'missing_managed' | 'in_flight' }
  | { status: 'failed'; error: string };
export type UpdateManagedAgyOptions = EnsureAgyInstalledOptions & {
  activeBinaryPath?: string;
  minVersion?: string;
};
export type ManagedAgyUpdaterHandle = {
  stop: () => void;
  checkNow: () => Promise<ManagedAgyUpdateResult>;
};
export type FreshenAgyBinaryOptions = EnsureAgyInstalledOptions & {
  updateTimeoutMs?: number;
};

const installPromises = new Map<string, Promise<AgyBinaryResolution>>();
const updatePromises = new Map<string, Promise<ManagedAgyUpdateResult>>();
const managedAgyUpdaters = new Map<string, ManagedAgyUpdaterHandle>();

/**
 * Build the `agy --version` child environment from process.env (never a bare
 * opts.env, which may be an isolated `{ PATH: '' }` discovery override) while
 * default-disabling the background self-updater and honoring an explicit
 * non-empty `AGY_CLI_DISABLE_AUTO_UPDATE` override.
 */
function agyVersionCheckEnv(overrideEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const explicit = overrideEnv?.[AGY_DISABLE_AUTO_UPDATE_ENV];
  if (typeof explicit === 'string' && explicit.trim().length > 0) {
    return { ...process.env, [AGY_DISABLE_AUTO_UPDATE_ENV]: explicit };
  }
  return withAgyAutoUpdateDisabled(process.env);
}

export function isAgyAutoUpdateDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[AGY_DISABLE_AUTO_UPDATE_ENV];
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

export async function readManagedAgyVersion(binaryPath: string): Promise<string | null> {
  try {
    const raw = await readFile(`${binaryPath}.version`, 'utf8');
    const text = raw.trim();
    if (!/^\d+\.\d+\.\d+$/.test(text)) return null;
    return parseAgyVersionOutput(text) ?? text;
  } catch {
    return null;
  }
}

async function writeManagedAgyVersionBestEffort(binaryPath: string, version: string): Promise<void> {
  try {
    await writeFile(`${binaryPath}.version`, `${version}\n`, 'utf8');
  } catch {}
}

async function cleanupOldAgyBinaries(destPath: string): Promise<void> {
  const dir = dirname(destPath);
  const prefix = `${basename(destPath)}.old.`;
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(prefix)) {
        await rm(join(dir, entry.name), { force: true, recursive: true }).catch(() => {});
      }
    }
  } catch {}
}

export function stagedAgyTempPath(destPath: string, platform: NodeJS.Platform): string {
  if (platform === 'win32' && destPath.toLowerCase().endsWith('.exe')) {
    return `${destPath.slice(0, -4)}.new.${Date.now()}.exe`;
  }
  return `${destPath}.new.${Date.now()}`;
}

async function replaceAgyBinary(tempDest: string, destPath: string, platform: NodeJS.Platform): Promise<void> {
  try {
    await rename(tempDest, destPath);
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (platform !== 'win32' || !code || !['EPERM', 'EBUSY', 'EACCES'].includes(code)) {
      throw err;
    }
  }
  const oldPath = `${destPath}.old.${Date.now()}`;
  let movedAside = false;
  try {
    if (existsSync(destPath)) {
      await rename(destPath, oldPath);
      movedAside = true;
    }
    await rename(tempDest, destPath);
  } catch (err) {
    if (movedAside && !existsSync(destPath)) {
      await rename(oldPath, destPath).catch(() => {});
    }
    throw err;
  }
}

async function probeAgyVersion(
  binaryPath: string,
  spawnFn: typeof spawn,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<string | null> {
  const { stdout } = await new Promise<{ stdout: string }>((resolvePromise, reject) => {
    const proc = spawnFn(binaryPath, ['--version'], { windowsHide: true, timeout: 10000, signal, env });
    let stdout = '';
    proc.stdout.on('data', (chunk) => (stdout += chunk.toString()));
    proc.on('close', (code) => (code === 0 ? resolvePromise({ stdout }) : reject(new Error('Version check failed'))));
    proc.on('error', reject);
  });
  return parseAgyVersionOutput(stdout);
}

function hasInFlightInstall(managedPath: string): boolean {
  const prefix = `${managedPath}:`;
  for (const key of installPromises.keys()) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

export function parseAgyVersionOutput(stdout: string): string | null {
  const lines = stdout.split('\n');
  for (const line of lines) {
    if (/^[IWEF]\d{4}\s+\d{2}:\d{2}:\d{2}/.test(line)) continue;
    const match = line.match(/(?:agy\s+v?|\s*v?)(\d+\.\d+\.\d+)(?:-[\w.]+)?\s*$/i);
    if (match) return match[1];
  }
  return null;
}

export function resolveAgyPlatformKey(platform: NodeJS.Platform, arch: string, isMusl?: boolean): string {
  switch (platform) {
    case 'darwin':
      return arch === 'arm64' ? 'darwin_arm64' : 'darwin_amd64';
    case 'win32':
      return arch === 'x64' ? 'windows_amd64' : 'windows_arm64';
    case 'linux': {
      const base = arch === 'x64' ? 'linux_amd64' : 'linux_arm64';
      return isMusl ? `${base}_musl` : base;
    }
    default:
      throw new Error(`Unsupported platform: ${platform} ${arch}`);
  }
}

export function managedAgyBinaryPath(dataRoot: string, platform?: NodeJS.Platform): string {
  const plat = platform ?? process.platform;
  return join(dataRoot, 'bin', plat === 'win32' ? 'agy.exe' : 'agy');
}

export function isAllowedAgyDownloadUrl(downloadUrl: string, manifestBaseUrl = DEFAULT_AGY_MANIFEST_BASE_URL): boolean {
  try {
    const url = new URL(downloadUrl);
    const manifestOrigin = new URL(manifestBaseUrl).origin;

    // Loopback is allowed only when the manifest itself is served from loopback.
    const isLoopback = (origin: string) =>
      origin.startsWith('http://127.0.0.1') || origin.startsWith('http://localhost');
    if (isLoopback(url.origin)) {
      return isLoopback(manifestOrigin);
    }

    // Everything else must be HTTPS (so ftp://storage.googleapis.com is rejected).
    if (url.protocol !== 'https:') return false;

    return url.hostname === 'storage.googleapis.com' || url.origin === manifestOrigin;
  } catch {
    return false;
  }
}

export async function resolveAgyBinary(opts: ResolveAgyOptions): Promise<AgyBinaryResolution | null> {
  const { dataRoot, agyPath, minVersion = MIN_AGY_VERSION, platform = process.platform, env = process.env, spawnFn = spawn, signal } = opts;
  const candidates = new Set<string>();

  // 1. Override path
  if (agyPath) candidates.add(agyPath);

  // 2. Managed path
  candidates.add(managedAgyBinaryPath(dataRoot, platform));

  // 3. System paths (derived from the supplied env, never process.env, so a
  // caller passing an isolated env cannot leak a host-level install such as
  // ~/.local/bin/agy into resolution).
  const pathDirs = (env.PATH || '').split(platform === 'win32' ? ';' : ':');
  if (platform === 'win32') {
    pathDirs.push(
      env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'agy') : '',
      env.USERPROFILE ? join(env.USERPROFILE, '.local', 'bin') : '',
      env.PROGRAMFILES || '',
    );
  } else {
    pathDirs.push(env.HOME ? join(env.HOME, '.local', 'bin') : '', '/usr/local/bin', '/usr/bin');
    if (platform === 'darwin') pathDirs.push('/opt/homebrew/bin');
  }

  for (const dir of pathDirs) {
    if (dir) {
      const binary = platform === 'win32' ? 'agy.exe' : 'agy';
      candidates.add(join(dir, binary));
    }
  }

  for (const candidate of candidates) {
    try {
      if (!existsSync(candidate)) continue;
      const { stdout } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
        const proc = spawnFn(candidate, ['--version'], { windowsHide: true, timeout: 10000, signal, env: agyVersionCheckEnv(opts.env) });
        let stdout = '', stderr = '';
        proc.stdout.on('data', (chunk) => (stdout += chunk.toString()));
        proc.stderr.on('data', (chunk) => (stderr += chunk.toString()));
        proc.on('close', (code) => (code === 0 ? resolve({ stdout, stderr }) : reject(new Error(stderr))));
        proc.on('error', reject);
      });
      const version = parseAgyVersionOutput(stdout);
      if (version && compareSemver(version, minVersion) >= 0) {
        return { path: candidate, version, source: agyPath === candidate ? 'override' : candidate.includes(join(dataRoot, 'bin')) ? 'managed' : 'system' };
      }
    } catch {
      continue;
    }
  }
  return null;
}

export async function ensureAgyInstalled(opts: EnsureAgyInstalledOptions): Promise<AgyBinaryResolution> {
  const {
    dataRoot,
    minVersion = MIN_AGY_VERSION,
    platform = process.platform,
    arch = process.arch,
    isMusl = false,
    manifestBaseUrl = DEFAULT_AGY_MANIFEST_BASE_URL,
    fetchFn = globalThis.fetch,
    spawnFn = spawn,
    onProgress,
    extractTarGz = defaultExtractTarGz,
    signal,
  } = opts;

  const managedPath = managedAgyBinaryPath(dataRoot, platform);
  const installKey = `${managedPath}:${minVersion}`;

  // Single-flight per managedPath
  if (installPromises.has(installKey)) {
    return installPromises.get(installKey)!;
  }

  const installPromise: Promise<AgyBinaryResolution> = (async (): Promise<AgyBinaryResolution> => {
    try {
      await mkdir(join(dataRoot, 'bin'), { recursive: true });
      onProgress?.('checking', 'Checking existing agy binary');
      const existing = await resolveAgyBinary({ ...opts, dataRoot });
      if (existing) {
        onProgress?.('ready', `Using existing ${existing.source} binary: ${existing.version}`);
        return existing;
      }

      const platformKey = resolveAgyPlatformKey(platform, arch, isMusl);
      const manifestUrl = `${manifestBaseUrl}/manifests/${platformKey}.json`;
      onProgress?.('downloading', `Fetching manifest from ${manifestUrl}`);

      const manifestResp = await fetchFn(manifestUrl, { signal });
      if (!manifestResp.ok) throw new Error(`Manifest fetch failed: ${manifestResp.status}`);
      const manifest = await manifestResp.json();

      if (!manifest.version || !manifest.url || !/^[a-f0-9]{128}$/.test(manifest.sha512)) {
        throw new Error('Invalid manifest format');
      }
      if (compareSemver(manifest.version, minVersion) < 0) {
        throw new Error(`Manifest version ${manifest.version} < required ${minVersion}`);
      }
      if (!isAllowedAgyDownloadUrl(manifest.url, manifestBaseUrl)) {
        throw new Error(`Disallowed download URL: ${manifest.url}`);
      }

      await mkdir(join(dataRoot, 'bin'), { recursive: true });
      const stagingDir = await mkdtemp(join(dataRoot, 'bin', '.staging-'));
      const archivePath = join(stagingDir, 'download');
      try {
        onProgress?.('downloading', `Downloading from ${manifest.url}`);
        const downloadResp = await fetchFn(manifest.url, { signal });
        if (!downloadResp.body) throw new Error('No response body');

        const hash = createHash('sha512');
        const fh = await open(archivePath, 'w');
        try {
          for await (const chunk of downloadResp.body as unknown as AsyncIterable<Uint8Array>) {
            await fh.write(chunk);
            hash.update(chunk);
          }
        } finally {
          await fh.close();
        }

        const actualSha512 = hash.digest('hex');
        if (actualSha512 !== manifest.sha512) {
          throw new Error(`SHA-512 mismatch: expected ${manifest.sha512}, got ${actualSha512}`);
        }

        onProgress?.('extracting', 'Extracting binary');
        const extractedDir = join(stagingDir, 'extracted');
        await mkdir(extractedDir, { recursive: true });

        if (manifest.url.endsWith('.tar.gz') || manifest.url.endsWith('.tgz')) {
          await extractTarGz(archivePath, extractedDir);
          // Find binary in extractedDir (top-level or one level deep)
          const files = await findBinaryInDir(extractedDir);
          if (files.length === 0) throw new Error('No binary found in archive');
          await rename(files[0], archivePath);
        }

        const destPath = managedPath;
        const tempDest = stagedAgyTempPath(destPath, platform);
        try {
          await rename(archivePath, tempDest);

          if (platform !== 'win32') {
            await chmod(tempDest, 0o755);
          }
          if (platform === 'darwin') {
            try {
              spawnFn('xattr', ['-d', 'com.apple.quarantine', tempDest], { windowsHide: true }).on('error', () => {});
            } catch {}
          }

          const version = await probeAgyVersion(tempDest, spawnFn, agyVersionCheckEnv(opts.env), signal);
          if (!version || compareSemver(version, minVersion) < 0) {
            throw new Error(`Installed binary version ${version} < required ${minVersion}`);
          }

          await cleanupOldAgyBinaries(destPath);
          await replaceAgyBinary(tempDest, destPath, platform);
          await writeManagedAgyVersionBestEffort(destPath, version);

          onProgress?.('ready', `Installed agy ${version} at ${destPath}`);
          return { path: destPath, version, source: 'managed' as const };
        } finally {
          await rm(tempDest, { force: true }).catch(() => {});
        }
      } finally {
        await rm(stagingDir, { recursive: true, force: true });
      }
    } catch (err) {
      onProgress?.('verifying', `Installation failed: ${err instanceof Error ? err.message : err}`);
      throw err;
    }
  })();

  installPromises.set(installKey, installPromise);
  try {
    return await installPromise;
  } finally {
    installPromises.delete(installKey);
  }
}

export async function updateManagedAgy(opts: UpdateManagedAgyOptions): Promise<ManagedAgyUpdateResult> {
  const {
    dataRoot,
    minVersion = MIN_AGY_VERSION,
    platform = process.platform,
    arch = process.arch,
    isMusl = false,
    manifestBaseUrl = DEFAULT_AGY_MANIFEST_BASE_URL,
    fetchFn = globalThis.fetch,
    spawnFn = spawn,
    extractTarGz = defaultExtractTarGz,
    signal,
    activeBinaryPath,
    env,
  } = opts;

  const managedPath = managedAgyBinaryPath(dataRoot, platform);

  if (updatePromises.has(managedPath) || hasInFlightInstall(managedPath)) {
    return { status: 'skipped', reason: 'in_flight' };
  }
  if (isAgyAutoUpdateDisabled(env ?? process.env)) {
    return { status: 'skipped', reason: 'disabled' };
  }
  if (activeBinaryPath && resolve(activeBinaryPath) !== resolve(managedPath)) {
    return { status: 'skipped', reason: 'not_managed' };
  }
  if (!existsSync(managedPath)) {
    return { status: 'skipped', reason: 'missing_managed' };
  }

  const updatePromise = (async (): Promise<ManagedAgyUpdateResult> => {
    let stagingDir: string | null = null;
    let tempDest: string | null = null;
    try {
      await cleanupOldAgyBinaries(managedPath);

      let currentVersion = await readManagedAgyVersion(managedPath);
      if (!currentVersion) {
        try {
          currentVersion = await probeAgyVersion(managedPath, spawnFn, agyVersionCheckEnv(opts.env), signal);
        } catch {
          currentVersion = null;
        }
      }

      const platformKey = resolveAgyPlatformKey(platform, arch, isMusl);
      const manifestUrl = `${manifestBaseUrl}/manifests/${platformKey}.json`;
      const manifestResp = await fetchFn(manifestUrl, { signal });
      if (!manifestResp.ok) throw new Error(`Manifest fetch failed: ${manifestResp.status}`);
      const manifest = await manifestResp.json();

      if (
        typeof manifest?.version !== 'string' ||
        manifest.version.trim().length === 0 ||
        typeof manifest?.url !== 'string' ||
        manifest.url.length === 0 ||
        typeof manifest?.sha512 !== 'string' ||
        !/^[a-f0-9]{128}$/.test(manifest.sha512)
      ) {
        throw new Error('Invalid manifest format');
      }
      if (!isAllowedAgyDownloadUrl(manifest.url, manifestBaseUrl)) {
        throw new Error(`Disallowed download URL: ${manifest.url}`);
      }

      if (currentVersion && compareSemver(manifest.version, currentVersion) <= 0) {
        await writeManagedAgyVersionBestEffort(managedPath, currentVersion);
        return { status: 'up_to_date', version: currentVersion, path: managedPath };
      }

      stagingDir = await mkdtemp(join(dataRoot, 'bin', '.staging-'));
      const archivePath = join(stagingDir, 'download');
      const downloadResp = await fetchFn(manifest.url, { signal });
      if (!downloadResp.ok) throw new Error(`Binary download failed: ${downloadResp.status}`);
      if (!downloadResp.body) throw new Error('No response body');

      const hash = createHash('sha512');
      const fh = await open(archivePath, 'w');
      try {
        for await (const chunk of downloadResp.body as unknown as AsyncIterable<Uint8Array>) {
          await fh.write(chunk);
          hash.update(chunk);
        }
      } finally {
        await fh.close();
      }

      const actualSha512 = hash.digest('hex');
      if (actualSha512 !== manifest.sha512) {
        throw new Error(`SHA-512 mismatch: expected ${manifest.sha512}, got ${actualSha512}`);
      }

      if (manifest.url.endsWith('.tar.gz') || manifest.url.endsWith('.tgz')) {
        const extractedDir = join(stagingDir, 'extracted');
        await mkdir(extractedDir, { recursive: true });
        await extractTarGz(archivePath, extractedDir);
        const files = await findBinaryInDir(extractedDir);
        if (files.length === 0) throw new Error('No binary found in archive');
        await rename(files[0], archivePath);
      }

      tempDest = stagedAgyTempPath(managedPath, platform);
      await rename(archivePath, tempDest);

      if (platform !== 'win32') {
        await chmod(tempDest, 0o755);
      }
      if (platform === 'darwin') {
        try {
          spawnFn('xattr', ['-d', 'com.apple.quarantine', tempDest], { windowsHide: true }).on('error', () => {});
        } catch {}
      }

      const installedVersion = await probeAgyVersion(tempDest, spawnFn, agyVersionCheckEnv(opts.env), signal);
      if (
        !installedVersion ||
        compareSemver(installedVersion, minVersion) < 0 ||
        compareSemver(installedVersion, manifest.version) < 0
      ) {
        throw new Error(`Installed binary version ${installedVersion} is not valid for manifest ${manifest.version}`);
      }

      await cleanupOldAgyBinaries(managedPath);
      await replaceAgyBinary(tempDest, managedPath, platform);
      tempDest = null;
      await writeManagedAgyVersionBestEffort(managedPath, installedVersion);

      return {
        status: 'updated',
        fromVersion: currentVersion,
        toVersion: installedVersion,
        path: managedPath,
      };
    } catch (err) {
      return { status: 'failed', error: err instanceof Error ? err.message : String(err) };
    } finally {
      if (tempDest) await rm(tempDest, { force: true }).catch(() => {});
      if (stagingDir) await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  })();

  updatePromises.set(managedPath, updatePromise);
  try {
    return await updatePromise;
  } finally {
    updatePromises.delete(managedPath);
  }
}

export function startManagedAgyUpdater(
  opts: UpdateManagedAgyOptions & {
    initialDelayMs?: number;
    intervalMs?: number;
    onResult?: (res: ManagedAgyUpdateResult) => void;
  },
): ManagedAgyUpdaterHandle {
  const managedPath = managedAgyBinaryPath(opts.dataRoot, opts.platform);
  const previous = managedAgyUpdaters.get(managedPath);
  if (previous) previous.stop();

  const initialDelayMs = opts.initialDelayMs ?? DEFAULT_AGY_UPDATE_INITIAL_DELAY_MS;
  const intervalMs = opts.intervalMs ?? DEFAULT_AGY_UPDATE_INTERVAL_MS;
  let stopped = false;
  let initialTimer: ReturnType<typeof setTimeout> | undefined;
  let intervalTimer: ReturnType<typeof setInterval> | undefined;

  const runCheck = async (): Promise<ManagedAgyUpdateResult> => {
    const result = await updateManagedAgy(opts);
    try {
      opts.onResult?.(result);
    } catch {}
    return result;
  };

  const handle: ManagedAgyUpdaterHandle = {
    stop: () => {
      if (stopped) return;
      stopped = true;
      if (initialTimer) clearTimeout(initialTimer);
      if (intervalTimer) clearInterval(intervalTimer);
      initialTimer = undefined;
      intervalTimer = undefined;
      if (managedAgyUpdaters.get(managedPath) === handle) {
        managedAgyUpdaters.delete(managedPath);
      }
    },
    checkNow: () => runCheck(),
  };

  managedAgyUpdaters.set(managedPath, handle);

  initialTimer = setTimeout(() => {
    if (stopped) return;
    void runCheck().catch(() => {});
    intervalTimer = setInterval(() => {
      if (stopped) return;
      void runCheck().catch(() => {});
    }, intervalMs);
    intervalTimer.unref?.();
  }, initialDelayMs);
  initialTimer.unref?.();

  return handle;
}

export function stopManagedAgyUpdater(dataRoot?: string, platform?: NodeJS.Platform): void {
  if (dataRoot === undefined) {
    for (const handle of [...managedAgyUpdaters.values()]) {
      handle.stop();
    }
    return;
  }
  const managedPath = managedAgyBinaryPath(dataRoot, platform);
  managedAgyUpdaters.get(managedPath)?.stop();
}

function runAgySelfUpdate(
  binaryPath: string,
  opts: FreshenAgyBinaryOptions,
): Promise<boolean> {
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolvePromise(ok);
    };
    try {
      const proc = opts.spawnFn
        ? opts.spawnFn(binaryPath, ['update'], {
            windowsHide: true,
            timeout: opts.updateTimeoutMs ?? 30_000,
            signal: opts.signal,
            env: opts.env ?? process.env,
          })
        : spawn(binaryPath, ['update'], {
            windowsHide: true,
            timeout: opts.updateTimeoutMs ?? 30_000,
            signal: opts.signal,
            env: opts.env ?? process.env,
          });
      proc.on('error', () => finish(false));
      proc.on('close', (code) => finish(code === 0));
    } catch {
      finish(false);
    }
  });
}

export async function freshenAgyBinary(
  found: { path: string; version: string | null; source: 'override' | 'managed' | 'system' },
  opts: FreshenAgyBinaryOptions,
): Promise<AgyBinaryResolution> {
  const { updateTimeoutMs: _updateTimeoutMs, ...ensureOpts } = opts;
  const minVersion = opts.minVersion ?? MIN_AGY_VERSION;
  const spawnFn = opts.spawnFn ?? spawn;

  if (found.source === 'system' && !isAgyAutoUpdateDisabled(opts.env ?? process.env)) {
    await runAgySelfUpdate(found.path, { ...opts, spawnFn });
    try {
      const newVersion = await probeAgyVersion(found.path, spawnFn, agyVersionCheckEnv(opts.env), opts.signal);
      if (newVersion && compareSemver(newVersion, minVersion) >= 0) {
        return { path: found.path, version: newVersion, source: 'system' };
      }
    } catch {}
  }

  return ensureAgyInstalled({ ...ensureOpts, agyPath: undefined });
}

async function findBinaryInDir(dir: string, depth = 0): Promise<string[]> {
  if (depth > 1) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await findBinaryInDir(fullPath, depth + 1)));
    } else if (entry.isFile()) {
      if (/^(antigravity|agy)(\.exe)?$/.test(entry.name)) {
        results.push(fullPath);
      }
    }
  }
  return results;
}

async function defaultExtractTarGz(archivePath: string, destDir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn('tar', ['-xzf', archivePath, '-C', destDir], { windowsHide: true });
    proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`tar failed with code ${code}`))));
    proc.on('error', reject);
  });
}
