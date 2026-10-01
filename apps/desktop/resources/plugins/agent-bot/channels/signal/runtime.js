// runtime.js — how this pack gets a working signal-cli (JRE + app), and where
// everything lives on disk.
//
// Nothing is bundled: signal-cli ships as a single ~120 MB archive (it carries
// libsignal native libraries for every desktop platform) and needs its own JRE.
// Both are downloaded on demand into dataRoot, hash-pinned, and can be deleted
// again from the settings page.
//
// Escape hatches for tests and advanced users (all optional):
//   FATIAO_SIGNAL_JAVA         absolute path to a `java` binary
//   FATIAO_SIGNAL_CLI          directory containing `lib/signal-cli-*.jar` (or the jar itself)
//   FATIAO_SIGNAL_RUNTIME_DIR  root that replaces <dataRoot>/signal
//
// All network access goes through http.js so selfchecks can inject a fake
// transport (zero real downloads).

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'

import { getBytes } from './http.js'
import { RPC_MAIN_CLASS, SIGNAL_CLI_VERSION } from './protocol.js'

// ── asset table ──
//
// Sources (all verified 2026-09-29 by reading the tagged release):
//   * signal-cli asset name + sha256: GitHub releases API for tag v0.14.8
//     (asset digest field) and `sha256sum` of the downloaded archive.
//     https://api.github.com/repos/AsamK/signal-cli/releases/tags/v0.14.8
//   * signal-cli requires "at least Java Runtime Environment (JRE) 25"
//     (README.md, "System requirements").
//   * Temurin checksums: the Adoptium API asset record for release
//     jdk-25.0.4.1+1 (`binary.package.checksum`); the download URL is the
//     immutable GitHub release asset, never a `latest` redirect.

const GITHUB_SIGNAL_CLI = `https://github.com/AsamK/signal-cli/releases/download/v${SIGNAL_CLI_VERSION}`

/** One archive for every desktop platform (verified: libsignal-client-0.102.1.jar
 *  inside it contains libsignal_jni_aarch64.dylib, libsignal_jni_amd64.dylib,
 *  libsignal_jni_amd64.so and signal_jni_amd64.dll). */
const CLI_ASSET = Object.freeze({
  name: `signal-cli-${SIGNAL_CLI_VERSION}.tar.gz`,
  url: `${GITHUB_SIGNAL_CLI}/signal-cli-${SIGNAL_CLI_VERSION}.tar.gz`,
  sha256: 'ccd408e831eff7e41ebaaf309704840bb00d78a7869f35ad700dbae5b5a5bb65',
  size: 125387917,
  archive: 'tar.gz',
})

const JRE_RELEASE = 'https://github.com/adoptium/temurin25-binaries/releases/download/jdk-25.0.4.1%2B1'

function jre(asset, sha256, size, archive) {
  return Object.freeze({ name: asset, url: `${JRE_RELEASE}/${asset}`, sha256, size, archive })
}

export const JRE_VERSION = '25.0.4.1+1'

export const ASSETS = Object.freeze({
  'darwin-arm64': Object.freeze({
    jre: jre('OpenJDK25U-jre_aarch64_mac_hotspot_25.0.4.1_1.tar.gz', '5b02bcc908da092e7e00b9772d4f9bbb87f44a60b7c90f7cf5a91a1d98f37e1b', 56208642, 'tar.gz'),
    cli: CLI_ASSET,
  }),
  'darwin-x64': Object.freeze({
    jre: jre('OpenJDK25U-jre_x64_mac_hotspot_25.0.4.1_1.tar.gz', '099cbc182af99ab454991a4230f0bdbf2b2ee3f61ce462d637aceaa12709380d', 42138276, 'tar.gz'),
    cli: CLI_ASSET,
  }),
  'linux-x64': Object.freeze({
    jre: jre('OpenJDK25U-jre_x64_linux_hotspot_25.0.4.1_1.tar.gz', '1731a34baadec5479258ea0202e4d5d865d2efeee60cb0c7d7eb056fe96ca219', 61718288, 'tar.gz'),
    cli: CLI_ASSET,
  }),
  'win32-x64': Object.freeze({
    // The Windows JRE is a .zip — the only platform whose asset is not a tarball.
    jre: jre('OpenJDK25U-jre_x64_windows_hotspot_25.0.4.1_1.zip', '4c95451cea98556def2c54f7782933f52a26d4a36bd85e1d59f0364464828b07', 58475080, 'zip'),
    cli: CLI_ASSET,
  }),
})

export const PLATFORM_KEYS = Object.freeze(Object.keys(ASSETS))

/**
 * Runtime key for the current machine.
 *
 * Windows on ARM runs the x64 build under emulation, and Linux only ships an
 * x86_64 native layer — the archive's libsignal-client jar contains exactly
 * libsignal_jni_aarch64.dylib / libsignal_jni_amd64.dylib / libsignal_jni_amd64.so
 * / signal_jni_amd64.dll (verified by listing the downloaded release), so any
 * other combination is reported as unsupported instead of installed broken.
 * macOS arm64 IS covered (libsignal_jni_aarch64.dylib).
 */
export function platformKey(platform = process.platform, arch = process.arch) {
  if (platform === 'win32') return 'win32-x64'
  if (platform === 'darwin') return arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64'
  if (platform === 'linux') return arch === 'x64' ? 'linux-x64' : ''
  return ''
}

export function assetsFor(platform = process.platform, arch = process.arch) {
  const key = platformKey(platform, arch)
  return { key, assets: key ? ASSETS[key] : null }
}

/** Rough download size shown in the settings page before anything is fetched. */
export function totalDownloadBytes(platform = process.platform, arch = process.arch) {
  const { assets } = assetsFor(platform, arch)
  if (!assets) return 0
  return assets.jre.size + assets.cli.size
}

// ── paths ──

export function runtimeRoot(dataRoot, env = process.env) {
  const override = String(env?.FATIAO_SIGNAL_RUNTIME_DIR ?? '').trim()
  if (override) return resolve(override)
  // Deliberately NOT moved under the agent-bot pack data dir: the ~180 MB
  // runtime was downloaded by the standalone signal-channel pack into this same
  // path, and keeping it means an upgrade never re-downloads. (Same pattern as
  // the knowledge pack's <dataRoot>/knowledge.)
  return join(String(dataRoot), 'signal-channel')
}

export function jreDir(dataRoot, platform = process.platform, env = process.env) {
  const key = platformKey(platform, process.arch)
  return join(runtimeRoot(dataRoot, env), 'runtime', key || 'unsupported')
}

export function appDir(dataRoot, env = process.env) {
  return join(runtimeRoot(dataRoot, env), 'app')
}

/** signal-cli account/config directory (kept inside dataRoot on purpose). */
export function configDir(dataRoot, env = process.env) {
  return join(runtimeRoot(dataRoot, env), 'config')
}

export function downloadsDir(dataRoot, env = process.env) {
  return join(runtimeRoot(dataRoot, env), 'download')
}

/** Name of the JRE launcher on a platform (Windows ships `java.exe`). */
export function javaBinaryName(platform = process.platform) {
  return platform === 'win32' ? 'java.exe' : 'java'
}

/** Depth-first search for a bundled `java` binary (JRE layouts differ per OS). */
export function findJavaBinary(root, depth = 5, platform = process.platform) {
  if (!root || depth < 0) return ''
  let names = []
  try {
    names = readdirSync(root)
  } catch {
    return ''
  }
  const binDir = names.includes('bin') ? join(root, 'bin') : ''
  if (binDir) {
    const candidate = join(binDir, javaBinaryName(platform))
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {
      /* keep looking */
    }
  }
  for (const name of names) {
    const child = join(root, name)
    try {
      if (!statSync(child).isDirectory()) continue
    } catch {
      continue
    }
    const hit = findJavaBinary(child, depth - 1, platform)
    if (hit) return hit
  }
  return ''
}

/** Depth-first search for `signal-cli-*.jar` inside an extracted distribution. */
export function findAppJar(root, depth = 3) {
  if (!root || depth < 0) return ''
  let names = []
  try {
    names = readdirSync(root)
  } catch {
    return ''
  }
  for (const name of names) {
    if (/^signal-cli-.*\.jar$/.test(name)) return join(root, name)
  }
  if (names.includes('lib')) {
    const hit = findAppJar(join(root, 'lib'), depth - 1)
    if (hit) return hit
  }
  for (const name of names) {
    const child = join(root, name)
    try {
      if (!statSync(child).isDirectory()) continue
    } catch {
      continue
    }
    const hit = findAppJar(child, depth - 1)
    if (hit) return hit
  }
  return ''
}

/**
 * Resolved launch configuration. `java` and `classpath` come from the escape
 * hatches when set, otherwise from the downloaded runtime.
 */
export function resolveRuntime(dataRoot, env = process.env, { platform = process.platform } = {}) {
  const javaOverride = String(env?.FATIAO_SIGNAL_JAVA ?? '').trim()
  const cliOverride = String(env?.FATIAO_SIGNAL_CLI ?? '').trim()

  const java = javaOverride || findJavaBinary(jreDir(dataRoot, platform, env), 5, platform)
  let classpath = ''
  if (cliOverride) {
    classpath = /\.jar$/i.test(cliOverride) ? resolve(cliOverride) : join(resolve(cliOverride), 'lib', '*')
  } else {
    const jar = findAppJar(appDir(dataRoot, env))
    // The whole lib dir goes on the classpath: the distribution jar is thin and
    // its dependencies sit next to it (verified by extracting the archive).
    classpath = jar ? join(dirname(jar), '*') : ''
  }
  return {
    java,
    classpath,
    ready: Boolean(java && classpath),
    configDir: configDir(dataRoot, env),
    appDir: appDir(dataRoot, env),
    jreDir: jreDir(dataRoot, platform, env),
    mainClass: RPC_MAIN_CLASS,
  }
}

/**
 * argv for one signal-cli invocation. `--data-dir` is a global option and must
 * come before the subcommand (man/signal-cli.1.adoc synopsis).
 *
 * MULTI-ACCOUNT: the daemon is ALWAYS started without `-a/--account`. Without an
 * account signal-cli runs in multi-account mode and serves every account
 * registered in that one data dir (man/signal-cli-jsonrpc.5.adoc → Multi-account
 * mode); `send`/`sendTyping`/`getAttachment` then name the account per request.
 * There is exactly ONE signal-cli process for the whole channel — never one per
 * account, and never a second `--data-dir`.
 *
 * The `-D…encoding=UTF-8` flags matter: Java reads stdin/writes stdout with
 * `stdin.encoding`/`stdout.encoding`, which default to the native code page on
 * Windows — Chinese message text would be mangled in both directions.
 */
export function buildArgs({ runtime, command = 'jsonRpc' }) {
  const args = [
    '--enable-native-access=ALL-UNNAMED',
    '-Dfile.encoding=UTF-8',
    '-Dstdin.encoding=UTF-8',
    '-Dstdout.encoding=UTF-8',
    '-Dstderr.encoding=UTF-8',
    '-cp',
    runtime.classpath,
    runtime.mainClass,
    '--data-dir',
    runtime.configDir,
  ]
  args.push(command)
  return args
}

// ── download / verify / extract ──

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function rmQuiet(dir) {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* best-effort */
  }
}

/** Absolute path of the system bsdtar on Windows (it reads both tar and zip). */
export function tarExe(systemRoot = process.env.SystemRoot) {
  return join(String(systemRoot || 'C:\\Windows'), 'System32', 'tar.exe')
}

/** PowerShell quoting: single-quoted literals expand nothing; an embedded
 *  quote is doubled. Paths with spaces therefore arrive as one token. */
function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

/**
 * Ordered extraction attempts for an archive — pure (no fs, no spawn) so the
 * Windows argv can be asserted from any host.
 *
 * Windows `.zip` goes through PowerShell Expand-Archive first and falls back to
 * the System32 bsdtar: a machine with a locked-down PowerShell (ExecutionPolicy
 * or ConstrainedLanguage) must still install. `.tar.gz` uses the system tar.
 */
export function extractPlan({
  file,
  dest,
  archive,
  platform = process.platform,
  systemRoot = process.env.SystemRoot,
  hasFile = existsSync,
} = {}) {
  const attempts = []
  if (archive === 'zip' && platform === 'win32') {
    const ps = join(String(systemRoot || 'C:\\Windows'), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    attempts.push({
      via: 'powershell',
      cmd: hasFile(ps) ? ps : 'powershell',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `Expand-Archive -LiteralPath ${psQuote(file)} -DestinationPath ${psQuote(dest)} -Force`,
      ],
    })
  }
  const sysTar = tarExe(systemRoot)
  attempts.push({
    via: 'tar',
    cmd: platform === 'win32' && hasFile(sysTar) ? sysTar : 'tar',
    args: archive === 'tar.gz' ? ['-xzf', file, '-C', dest] : ['-xf', file, '-C', dest],
  })
  return attempts
}

function runFile(cmd, args) {
  return new Promise((resolveRun) => {
    let child
    try {
      child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    } catch (e) {
      resolveRun({ code: -1, stderr: e instanceof Error ? e.message : String(e) })
      return
    }
    let err = ''
    child.stderr?.on('data', (d) => {
      if (err.length < 4000) err += d.toString('utf8')
    })
    child.on('error', (e) => resolveRun({ code: -1, stderr: e?.message || String(e) }))
    child.on('close', (code) => resolveRun({ code: code ?? -1, stderr: err }))
  })
}

/**
 * Extracts an archive into `dest`, trying each attempt from `extractPlan` in
 * order (see there for the Windows strategy). Never throws: the caller decides.
 * `opts` carries the test seams `platform` / `systemRoot` / `hasFile` / `run`.
 */
export async function extractArchive(file, dest, archive, opts = {}) {
  mkdirSync(dest, { recursive: true })
  const run = opts.run || runFile
  const failures = []
  for (const attempt of extractPlan({ ...opts, file, dest, archive })) {
    const res = await run(attempt.cmd, attempt.args)
    if (res.code === 0) return { ok: true, via: attempt.via }
    const detail = String(res.stderr || '').trim() || `exit ${res.code}`
    failures.push(`${attempt.via}: ${detail}`)
  }
  return { ok: false, message: failures.join(' | ') }
}

/**
 * Downloads one asset, verifies its sha256, extracts it into `dest` and removes
 * the archive. A hash mismatch deletes the download and throws — never install
 * an unverified binary.
 */
export async function fetchAsset({ asset, dest, downloadDir, onProgress, label, extract }) {
  mkdirSync(downloadDir, { recursive: true })
  const temp = join(downloadDir, asset.name)
  onProgress?.({ phase: 'downloading', label, total: asset.size, received: 0, percent: 0 })
  const res = await getBytes({ url: asset.url, timeoutMs: 30 * 60 * 1000 })
  if (res.ok === false || res.status >= 400) {
    const err = new Error(`下载失败 (HTTP ${res.status}): ${asset.url}`)
    err.code = 'E_RUNTIME_DOWNLOAD'
    throw err
  }
  const buf = Buffer.isBuffer(res.body) ? res.body : Buffer.from(res.body || [])
  onProgress?.({ phase: 'verifying', label, total: asset.size, received: buf.length, percent: 100 })
  if (asset.size && buf.length !== asset.size) {
    const err = new Error(`下载内容大小不符：期望 ${asset.size} 字节，实际 ${buf.length} 字节`)
    err.code = 'E_RUNTIME_SIZE'
    throw err
  }
  const digest = sha256(buf)
  if (digest !== asset.sha256) {
    // Do not keep the bytes: a partly-written or proxied response must never be
    // left behind to be extracted on the next attempt.
    rmQuiet(temp)
    const err = new Error(`校验失败（sha256 不匹配）: ${asset.name}`)
    err.code = 'E_RUNTIME_SHA'
    err.expected = asset.sha256
    err.actual = digest
    throw err
  }
  writeFileSync(temp, buf)
  onProgress?.({ phase: 'extracting', label, total: asset.size, received: buf.length, percent: 100 })
  const out = await extractArchive(temp, dest, asset.archive, extract)
  rmQuiet(temp)
  if (!out.ok) {
    const err = new Error(`解压失败: ${out.message}`)
    err.code = 'E_RUNTIME_EXTRACT'
    throw err
  }
  return { ok: true, bytes: buf.length }
}

/**
 * Downloads and installs everything needed to run signal-cli. Idempotent:
 * an already-installed component is skipped.
 */
export async function installRuntime({
  dataRoot,
  env = process.env,
  onProgress,
  force = false,
  platform = process.platform,
  arch = process.arch,
  run,
} = {}) {
  const { key, assets } = assetsFor(platform, arch)
  if (!assets) {
    const err = new Error(`当前平台暂不支持（${platform}/${arch}）`)
    err.code = 'E_RUNTIME_PLATFORM'
    throw err
  }
  const jre = jreDir(dataRoot, platform, env)
  const app = appDir(dataRoot, env)
  const dl = downloadsDir(dataRoot, env)
  const extract = { platform, run }
  const javaBin = String(env?.FATIAO_SIGNAL_JAVA ?? '').trim() || findJavaBinary(jre, 5, platform)
  const cliOverride = String(env?.FATIAO_SIGNAL_CLI ?? '').trim()

  if (force || !javaBin) {
    rmQuiet(jre)
    await fetchAsset({ asset: assets.jre, dest: jre, downloadDir: dl, onProgress, label: 'jre', extract })
  }
  // An explicit signal-cli path means the user already has one: never download
  // over it (and never silently ignore what they pointed at).
  const jar = cliOverride || findAppJar(app)
  if (force || !jar) {
    rmQuiet(app)
    await fetchAsset({ asset: assets.cli, dest: app, downloadDir: dl, onProgress, label: 'cli', extract })
  }
  const resolved = resolveRuntime(dataRoot, env, { platform })
  if (!resolved.ready) {
    const err = new Error('安装完成但未找到可用的 Java 或 signal-cli 主程序')
    err.code = 'E_RUNTIME_INCOMPLETE'
    throw err
  }
  onProgress?.({ phase: 'ready', label: 'done', percent: 100 })
  return { ok: true, platform: key, java: resolved.java, classpath: resolved.classpath }
}

/** Removes the downloaded runtime (and, with it, the ability to run at all). */
export function deleteRuntime(dataRoot, env = process.env) {
  // FATIAO_SIGNAL_RUNTIME_DIR points at a directory that is not ours (a system
  // JRE, a shared checkout): never delete through it. FATIAO_SIGNAL_JAVA/CLI
  // only *point* elsewhere, so the downloaded directories stay ours to remove.
  if (String(env?.FATIAO_SIGNAL_RUNTIME_DIR ?? '').trim()) {
    return { ok: false, reason: 'env-override' }
  }
  rmQuiet(join(runtimeRoot(dataRoot, env), 'runtime'))
  rmQuiet(join(runtimeRoot(dataRoot, env), 'app'))
  rmQuiet(join(runtimeRoot(dataRoot, env), 'download'))
  return { ok: true }
}

/**
 * Removes the signal-cli account data. Local-only: the phone keeps showing the
 * linked device until the user removes it there, which the settings page says.
 */
export function deleteConfigDir(dataRoot, env = process.env) {
  rmQuiet(configDir(dataRoot, env))
  return { ok: true }
}

export function runtimeState(dataRoot, env = process.env) {
  const { key } = assetsFor()
  const resolved = resolveRuntime(dataRoot, env)
  return {
    platform: key,
    supported: Boolean(key),
    ready: resolved.ready,
    java: resolved.java,
    classpath: resolved.classpath,
    hasApp: Boolean(findAppJar(appDir(dataRoot, env))),
    hasJre: Boolean(findJavaBinary(jreDir(dataRoot, process.platform, env))),
    downloadBytes: totalDownloadBytes(),
    jreVersion: JRE_VERSION,
    cliVersion: SIGNAL_CLI_VERSION,
  }
}
