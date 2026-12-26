import { compareSemver, MIN_AGY_VERSION } from '../oauth/providers/antigravityUsage.js';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, open, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { AGY_DISABLE_AUTO_UPDATE_ENV, withAgyAutoUpdateDisabled } from './acpClient.js';

export const DEFAULT_AGY_MANIFEST_BASE_URL = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app';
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

const installPromises = new Map<string, Promise<AgyBinaryResolution>>();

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
        const tempDest = `${destPath}.new.${Date.now()}`;
        await rename(archivePath, tempDest);
        await rename(tempDest, destPath);

        if (platform !== 'win32') {
          await chmod(destPath, 0o755);
        }
        if (platform === 'darwin') {
          try {
            spawnFn('xattr', ['-d', 'com.apple.quarantine', destPath], { windowsHide: true }).on('error', () => {});
          } catch {}
        }

        const { stdout } = await new Promise<{ stdout: string }>((resolve, reject) => {
          const proc = spawnFn(destPath, ['--version'], { windowsHide: true, env: agyVersionCheckEnv(opts.env) });
          let stdout = '';
          proc.stdout.on('data', (chunk) => (stdout += chunk.toString()));
          proc.on('close', (code) => (code === 0 ? resolve({ stdout }) : reject(new Error('Version check failed'))));
          proc.on('error', reject);
        });
        const version = parseAgyVersionOutput(stdout);
        if (!version || compareSemver(version, minVersion) < 0) {
          throw new Error(`Installed binary version ${version} < required ${minVersion}`);
        }

        onProgress?.('ready', `Installed agy ${version} at ${destPath}`);
        return { path: destPath, version, source: 'managed' as const };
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
