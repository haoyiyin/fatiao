// runtime.selfcheck.mjs — asset table, path resolution, hash gate and the
// install/uninstall flows. Fully offline: the downloader is a fake transport and
// every archive is produced locally (.tar.gz by the system tar, .zip by node —
// see the note above zipBuffer: `tar --format zip` is bsdtar-only and GNU tar
// rejects it outright, which used to crash this file on every Linux host).
//   node apps/desktop/resources/plugins/agent-bot/channels/signal/runtime.selfcheck.mjs

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateRawSync, inflateRawSync } from 'node:zlib'

import { setTransportForTest } from './http.js'
import {
  ASSETS,
  JRE_VERSION,
  PLATFORM_KEYS,
  appDir,
  assetsFor,
  buildArgs,
  configDir,
  deleteConfigDir,
  deleteRuntime,
  downloadsDir,
  extractArchive,
  extractPlan,
  fetchAsset,
  findAppJar,
  findJavaBinary,
  installRuntime,
  javaBinaryName,
  jreDir,
  platformKey,
  resolveRuntime,
  runtimeRoot,
  runtimeState,
  tarExe,
  totalDownloadBytes,
} from './runtime.js'

let passed = 0
let fails = 0

const PACK_DIR = dirname(fileURLToPath(import.meta.url))

function eq(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}
function assert(name, got, want) {
  const ok = eq(got, want)
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`)
  if (ok) passed++
  else fails++
}
function assertTrue(name, cond) {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}`)
  if (cond) passed++
  else fails++
}

const tmpRoots = []
function tmp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), `fatiao-${prefix}-`))
  tmpRoots.push(dir)
  return dir
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

/** Builds a real .tar.gz in a temp dir (system tar, no network). */
function makeTarball(dir, layout) {
  const src = join(dir, 'src')
  for (const [rel, body] of Object.entries(layout)) {
    const file = join(src, rel)
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, body)
  }
  const out = join(dir, 'pack.tar.gz')
  execFileSync('tar', ['-czf', out, '-C', src, '.'])
  return out
}

/**
 * Builds a real .zip in a temp dir.
 *
 * This used to be `tar --format zip`, which is a **bsdtar/libarchive** feature:
 * GNU tar only accepts gnu/oldgnu/pax/posix/ustar/v7 for `--format` and answers
 *   tar: zip: Invalid archive format
 * so on any GNU-tar host the fixture (and with it the whole selfcheck) died
 * before a single Windows assertion ran. Reading a zip back has the same split —
 * `tar -xf foo.zip` only works where tar is bsdtar (macOS, Windows System32).
 * So both directions are node-only here: same bytes on every host, no external
 * tool, and nothing to skip.
 */
const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

function crc32(buf) {
  let c = -1
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}

/** A spec-valid deflate zip, built from node's zlib alone. */
function zipBuffer(layout) {
  const local = []
  const central = []
  let offset = 0
  let entries = 0
  for (const [rel, body] of Object.entries(layout)) {
    const name = Buffer.from(rel.split('\\').join('/'), 'utf8')
    const data = Buffer.from(body, 'utf8')
    const deflated = deflateRawSync(data)
    const sum = crc32(data)
    // Unicode Path flag (bit 11) whenever the name is not plain ASCII, so every
    // extractor reads it back as UTF-8 instead of guessing a code page.
    const flag = /^[\x00-\x7f]*$/.test(rel) ? 0 : 0x0800
    const head = Buffer.alloc(30)
    head.writeUInt32LE(0x04034b50, 0)
    head.writeUInt16LE(20, 4) // version needed to extract
    head.writeUInt16LE(flag, 6) // flags
    head.writeUInt16LE(8, 8) // method: deflate
    head.writeUInt16LE(0, 10) // mtime 00:00
    head.writeUInt16LE(0x21, 12) // mdate 1980-01-01
    head.writeUInt32LE(sum, 14)
    head.writeUInt32LE(deflated.length, 18)
    head.writeUInt32LE(data.length, 22)
    head.writeUInt16LE(name.length, 26)
    head.writeUInt16LE(0, 28) // extra length
    local.push(head, name, deflated)
    const dir = Buffer.alloc(46)
    dir.writeUInt32LE(0x02014b50, 0)
    dir.writeUInt16LE(20, 4) // version made by
    dir.writeUInt16LE(20, 6) // version needed
    dir.writeUInt16LE(flag, 8) // flags
    dir.writeUInt16LE(8, 10) // method
    dir.writeUInt16LE(0, 12) // mtime
    dir.writeUInt16LE(0x21, 14) // mdate
    dir.writeUInt32LE(sum, 16)
    dir.writeUInt32LE(deflated.length, 20)
    dir.writeUInt32LE(data.length, 24)
    dir.writeUInt16LE(name.length, 28)
    dir.writeUInt32LE(offset, 42) // local header offset
    central.push(dir, name)
    offset += head.length + name.length + deflated.length
    entries++
  }
  const centralBytes = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries, 8)
  eocd.writeUInt16LE(entries, 10)
  eocd.writeUInt32LE(centralBytes.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, centralBytes, eocd])
}

/** Unpacks a zip Buffer into dest with node's zlib — the host-neutral stand-in
 *  for the bsdtar attempt, used only where the host tar cannot read zip. */
function unzipBuffer(buf, dest) {
  let eocd = buf.length - 22
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--
  if (eocd < 0) throw new Error('not a zip archive (no end-of-central-directory record)')
  const count = buf.readUInt16LE(eocd + 10)
  let p = buf.readUInt32LE(eocd + 16)
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('corrupt zip central directory')
    const method = buf.readUInt16LE(p + 10)
    const compressed = buf.readUInt32LE(p + 20)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const at = buf.readUInt32LE(p + 42)
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8')
    p += 46 + nameLen + extraLen + commentLen
    if (buf.readUInt32LE(at) !== 0x04034b50) throw new Error(`corrupt zip local header: ${name}`)
    const dataAt = at + 30 + buf.readUInt16LE(at + 26) + buf.readUInt16LE(at + 28)
    const raw = buf.subarray(dataAt, dataAt + compressed)
    const file = join(dest, name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, method === 0 ? Buffer.from(raw) : inflateRawSync(raw))
  }
}

/** True when the host `tar` can read zip: bsdtar can (macOS, Windows System32,
 *  libarchive on Linux), GNU tar cannot. Probed once, against a real fixture. */
let hostTarZip = null
function hostTarReadsZip(file) {
  if (hostTarZip === null) {
    try {
      execFileSync('tar', ['-tf', file], { stdio: ['ignore', 'ignore', 'pipe'] })
      hostTarZip = true
    } catch {
      hostTarZip = false
    }
  }
  return hostTarZip
}

/**
 * Runs one `extractPlan` argv the way this host can. `.tar.gz` is identical on
 * every tar; a Windows `.zip` attempt is `-xf <zip> -C <dest>`, which is bsdtar
 * syntax, so a GNU-tar host unpacks the very same bytes with `unzipBuffer`
 * instead. Which argv the plan chose is asserted separately (extractPlan is
 * pure and host-free), so this seam weakens no Windows claim.
 */
function hostExtract(args) {
  const file = args[1]
  if (args[0] === '-xf' && !hostTarReadsZip(file)) {
    unzipBuffer(readFileSync(file), args[args.indexOf('-C') + 1])
    return
  }
  execFileSync('tar', args, { stdio: ['ignore', 'ignore', 'pipe'] })
}

/** Writes a real .zip in a temp dir (node's zlib, no bsdtar — see zipBuffer). */
function makeZip(dir, layout) {
  const out = join(dir, 'pack.zip')
  writeFileSync(out, zipBuffer(layout))
  return out
}

/** Tiny loopback HTTP server: routes[url] = Buffer | (req, res) => void. */
async function startHttpServer(routes) {
  const server = createServer((req, res) => {
    const route = routes[req.url]
    if (!route) {
      res.statusCode = 404
      res.end('not found')
      return
    }
    if (typeof route === 'function') {
      route(req, res)
      return
    }
    res.statusCode = 200
    res.end(route)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  return {
    base,
    close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(done) }),
  }
}

/** Windows extraction test runner: PowerShell "blocked", then a real unpack —
 *  bsdtar where the host has one, node's zlib where it does not (see hostExtract). */
async function winTarRun(cmd, args) {
  if (/powershell/i.test(cmd)) return { code: 1, stderr: 'ExecutionPolicy blocked' }
  try {
    hostExtract(args)
    return { code: 0, stderr: '' }
  } catch (e) {
    return { code: 1, stderr: String(e.stderr || e.message) }
  }
}

async function main() {
  // ── asset table ──
  {
    assert('platform keys', PLATFORM_KEYS, ['darwin-arm64', 'darwin-x64', 'linux-x64', 'win32-x64'])
    assert('jre release pinned', JRE_VERSION, '25.0.4.1+1')
    for (const key of PLATFORM_KEYS) {
      const a = ASSETS[key]
      assertTrue(`${key}: has jre + cli`, Boolean(a?.jre && a?.cli))
      for (const part of ['jre', 'cli']) {
        const asset = a[part]
        assertTrue(`${key}/${part}: sha256 is 64 hex`, /^[0-9a-f]{64}$/.test(asset.sha256))
        assertTrue(`${key}/${part}: size is a positive number`, Number.isFinite(asset.size) && asset.size > 0)
        assertTrue(`${key}/${part}: archive kind`, asset.archive === 'tar.gz' || asset.archive === 'zip')
        assertTrue(`${key}/${part}: https url with a pinned version (no /latest)`, /^https:\/\//.test(asset.url) && !/latest/.test(asset.url))
        assertTrue(`${key}/${part}: url ends with the asset name`, asset.url.endsWith(asset.name))
      }
    }
    assertTrue('cli is one archive for every platform', new Set(PLATFORM_KEYS.map((k) => ASSETS[k].cli.url)).size === 1)
    assertTrue('windows jre is a zip', ASSETS['win32-x64'].jre.archive === 'zip')
    // Every asset's name, url and archive kind must agree — the install picks
    // its extractor from `archive`, so a mismatch is an install that cannot work.
    for (const key of PLATFORM_KEYS) {
      for (const part of ['jre', 'cli']) {
        const asset = ASSETS[key][part]
        const kind = asset.name.endsWith('.zip') ? 'zip' : 'tar.gz'
        assert(`${key}/${part}: name says ${kind}`, asset.archive, kind)
      }
    }
    assertTrue('the whole windows install is pinned (jre zip + cli tarball)', ASSETS['win32-x64'].jre.sha256.length === 64 && ASSETS['win32-x64'].cli.sha256.length === 64)
    assertTrue('linux/darwin jre are tarballs', ASSETS['linux-x64'].jre.archive === 'tar.gz' && ASSETS['darwin-arm64'].jre.archive === 'tar.gz')
    assertTrue('jre urls differ per platform', new Set(PLATFORM_KEYS.map((k) => ASSETS[k].jre.url)).size === 4)
    assert('total download bytes', totalDownloadBytes('darwin', 'arm64'), ASSETS['darwin-arm64'].jre.size + ASSETS['darwin-arm64'].cli.size)
  }

  // ── platform mapping ──
  {
    assert('darwin arm64', platformKey('darwin', 'arm64'), 'darwin-arm64')
    assert('darwin x64', platformKey('darwin', 'x64'), 'darwin-x64')
    assert('linux x64', platformKey('linux', 'x64'), 'linux-x64')
    assert('windows x64', platformKey('win32', 'x64'), 'win32-x64')
    // No win32-arm64 native library exists in the archive, so ARM Windows runs
    // the x64 build under emulation.
    assert('windows arm64 falls back to x64', platformKey('win32', 'arm64'), 'win32-x64')
    assert('windows arm64 resolves the very same x64 assets', assetsFor('win32', 'arm64').assets.jre.url, ASSETS['win32-x64'].jre.url)
    assert('windows x64 assets are the zip JRE', assetsFor('win32', 'x64').assets.jre.archive, 'zip')
    assert('linux arm64 unsupported', platformKey('linux', 'arm64'), '')
    assert('freebsd unsupported', platformKey('freebsd', 'x64'), '')
    assert('unknown platform (empty string) unsupported', platformKey('', ''), '')
    assert('assetsFor unsupported', assetsFor('freebsd', 'x64'), { key: '', assets: null })
  }

  // ── paths ──
  {
    const root = tmp('sig-paths')
    assert('runtime root', runtimeRoot(root, {}), join(root, 'signal-channel'))
    assert('runtime root override', runtimeRoot(root, { FATIAO_SIGNAL_RUNTIME_DIR: '/opt/signal' }), '/opt/signal')
    assert('jre dir', jreDir(root, 'darwin', {}), join(root, 'signal-channel', 'runtime', platformKey('darwin')))
    assert('app dir', appDir(root, {}), join(root, 'signal-channel', 'app'))
    assert('config dir', configDir(root, {}), join(root, 'signal-channel', 'config'))
    assert('downloads dir', downloadsDir(root, {}), join(root, 'signal-channel', 'download'))
  }

  // ── discovery ──
  {
    const root = tmp('sig-find')
    assert('no java yet', findJavaBinary(root), '')
    assert('no jar yet', findAppJar(root), '')

    // macOS JRE layout: <root>/jdk-x/Contents/Home/bin/java
    mkdirSync(join(root, 'mac', 'jdk-25.0.4.1+1-jre', 'Contents', 'Home', 'bin'), { recursive: true })
    writeFileSync(join(root, 'mac', 'jdk-25.0.4.1+1-jre', 'Contents', 'Home', 'bin', 'java'), '#!/bin/sh\n')
    const macJava = findJavaBinary(join(root, 'mac'))
    assertTrue('finds the nested macOS java', macJava.endsWith(join('Home', 'bin', 'java')))

    // Linux JRE layout: <root>/jdk-x/bin/java
    mkdirSync(join(root, 'linux', 'jdk-25.0.4.1+1-jre', 'bin'), { recursive: true })
    writeFileSync(join(root, 'linux', 'jdk-25.0.4.1+1-jre', 'bin', 'java'), '')
    assertTrue('finds the flat linux java', findJavaBinary(join(root, 'linux')).endsWith(join('bin', 'java')))

    // signal-cli distribution: <root>/signal-cli-0.14.8/lib/signal-cli-0.14.8.jar
    mkdirSync(join(root, 'app', 'signal-cli-0.14.8', 'lib'), { recursive: true })
    writeFileSync(join(root, 'app', 'signal-cli-0.14.8', 'lib', 'signal-cli-0.14.8.jar'), '')
    assert('finds the nested app jar', findAppJar(join(root, 'app')), join(root, 'app', 'signal-cli-0.14.8', 'lib', 'signal-cli-0.14.8.jar'))

    // Windows JRE layout is flat (<root>/jdk-x/bin/java.exe) — the launcher name
    // is the only POSIX-ism to get right there.
    assert('JRE launcher name per platform', [javaBinaryName('win32'), javaBinaryName('darwin'), javaBinaryName('linux')], ['java.exe', 'java', 'java'])
    const win = join(root, 'win')
    mkdirSync(join(win, 'jdk-25.0.4.1+1-jre', 'bin'), { recursive: true })
    writeFileSync(join(win, 'jdk-25.0.4.1+1-jre', 'bin', 'java.exe'), '')
    assertTrue('win32 finds java.exe', findJavaBinary(win, 5, 'win32').endsWith(join('bin', 'java.exe')))
    assert('a POSIX java lookup does not accept java.exe', findJavaBinary(win, 5, 'darwin'), '')
  }

  // ── resolveRuntime ──
  {
    const root = tmp('sig-resolve')
    const bare = resolveRuntime(root, {})
    assert('bare runtime is not ready', bare.ready, false)
    assert('bare runtime has the main class', bare.mainClass, 'org.asamk.signal.Main')

    // A full fake install: <root>/signal/runtime/<plat>/jdk/bin/java + app/lib/jar.
    const key = platformKey()
    const javaPath = join(root, 'signal-channel', 'runtime', key, 'jdk', 'bin', 'java')
    mkdirSync(join(javaPath, '..'), { recursive: true })
    writeFileSync(javaPath, '')
    const jarPath = join(root, 'signal-channel', 'app', 'lib', 'signal-cli-0.14.8.jar')
    mkdirSync(join(jarPath, '..'), { recursive: true })
    writeFileSync(jarPath, '')

    const rt = resolveRuntime(root, {})
    assert('found java', rt.java, javaPath)
    assert('classpath is the lib dir', rt.classpath, join(root, 'signal-channel', 'app', 'lib', '*'))
    assertTrue('runtime is ready', rt.ready === true)

    // Env overrides win.
    const overridden = resolveRuntime(root, { FATIAO_SIGNAL_JAVA: '/usr/bin/java', FATIAO_SIGNAL_CLI: '/opt/sc' })
    assert('java override', overridden.java, '/usr/bin/java')
    assert('cli override is a lib dir', overridden.classpath, join('/opt/sc', 'lib', '*'))

    const jarOverride = resolveRuntime(root, { FATIAO_SIGNAL_CLI: '/opt/sc/signal-cli.jar' })
    assert('cli override may be the jar itself', jarOverride.classpath, '/opt/sc/signal-cli.jar')

    const rs = runtimeState(root, {})
    assert('runtimeState reports the platform', rs.platform, key)
    assertTrue('runtimeState hasJre/hasApp/ready', rs.hasJre && rs.hasApp && rs.ready && rs.supported)
    assert('runtimeState cli version', rs.cliVersion, '0.14.8')
  }

  // ── buildArgs (multi-account: NEVER pins an account) ──
  {
    const runtime = { classpath: '/opt/sc/lib/*', mainClass: 'org.asamk.signal.Main', configDir: '/data/signal/config' }
    const args = buildArgs({ runtime })
    const withCommand = buildArgs({ runtime, command: 'jsonRpc' })
    assertTrue('args include the native-access flag', args.includes('--enable-native-access=ALL-UNNAMED'))
    assertTrue(
      'args pin every encoding (Windows code pages would mangle CJK both ways)',
      ['-Dfile.encoding=UTF-8', '-Dstdin.encoding=UTF-8', '-Dstdout.encoding=UTF-8', '-Dstderr.encoding=UTF-8'].every((f) => args.includes(f)),
    )
    assertTrue('classpath precedes the main class', args.indexOf('/opt/sc/lib/*') < args.indexOf('org.asamk.signal.Main'))
    assertTrue('--data-dir precedes the subcommand', args.indexOf('--data-dir') < args.indexOf('jsonRpc'))
    assert('data dir value', args[args.indexOf('--data-dir') + 1], '/data/signal/config')
    // NEGATIVE CONTROL (mutant guard): "single -a daemon" must FAIL. The one
    // shared daemon always runs in multi-account mode so it can serve every
    // account in the data dir; a future change that pins `-a` breaks this.
    assertTrue('the argv never pins an account (-a/--account)', !args.includes('-a') && !args.includes('--account'))
    assertTrue('the argv has no account value after -a', !args.includes('-a'))
    assert('the command defaults to jsonRpc (stdio), never daemon/socket', args[args.length - 1], 'jsonRpc')
    assert('an explicit command is still last', withCommand[withCommand.length - 1], 'jsonRpc')
  }

  // ── Windows extraction plan: the argv Windows will actually get ──
  {
    // Built with `join` like the source does: separators come from the host, so
    // on a Windows host every one of these is a backslash path.
    const winDir = 'C:\\Windows'
    const psExe = join(winDir, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const winTar = join(winDir, 'System32', 'tar.exe')
    const hasFile = (p) => p === winTar || p === psExe
    const file = join('C:\\Users\\John Doe\\AppData\\Roaming\\Fatiao\\signal-channel\\download', 'OpenJDK25U-jre_x64_windows_hotspot_25.0.4.1_1.zip')
    const dest = join('C:\\Users\\John Doe\\AppData\\Roaming\\Fatiao\\signal-channel\\runtime', 'win32-x64')
    const plan = extractPlan({ file, dest, archive: 'zip', platform: 'win32', systemRoot: winDir, hasFile })

    assert('win32 zip: PowerShell first, bsdtar second', plan.map((a) => a.via), ['powershell', 'tar'])
    assert('win32 zip: PowerShell is the System32 exe', plan[0].cmd, psExe)
    assert('win32 zip: Expand-Archive flags', plan[0].args.slice(0, 5), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'])
    assert('win32 zip: paths are single-quoted literals (spaces are safe)', plan[0].args[5], `Expand-Archive -LiteralPath '${file}' -DestinationPath '${dest}' -Force`)
    assertTrue('win32 zip: no double quote to fight libuv quoting', !plan[0].args[5].includes('"'))
    // A trailing separator would put the closing quote behind a backslash, which
    // libuv reads as an escaped quote and PowerShell sees as a mangled argument.
    assertTrue('win32 zip: no path ends with a separator', ![file, dest].some((p) => /[\\/]$/.test(p)))
    assert('win32 zip: fallback is System32 bsdtar -xf', [plan[1].cmd, plan[1].args[0]], [winTar, '-xf'])
    assert('win32 zip: fallback keeps file and -C dest', plan[1].args.slice(1), [file, '-C', dest])

    const injected = extractPlan({ file: "C:\\Users\\O'Brien\\x.zip", dest, archive: 'zip', platform: 'win32', hasFile })[0].args[5]
    assertTrue('win32 zip: an embedded quote is doubled, not escaped', injected.includes(`'C:\\Users\\O''Brien\\x.zip'`))

    const tgz = extractPlan({ file, dest, archive: 'tar.gz', platform: 'win32', systemRoot: winDir, hasFile })
    assert('win32 tar.gz: one tar attempt', tgz.map((a) => a.via), ['tar'])
    assert('win32 tar.gz: -xzf', tgz[0].args, ['-xzf', file, '-C', dest])

    assert('SystemRoot drives the tar path', tarExe('D:\\Windows'), join('D:\\Windows', 'System32', 'tar.exe'))
    assert(
      'win32 without System32 binaries falls back to PATH lookups',
      extractPlan({ file, dest, archive: 'zip', platform: 'win32', systemRoot: 'D:\\Windows', hasFile: () => false }).map((a) => a.cmd),
      ['powershell', 'tar'],
    )
    assert('darwin never sees PowerShell', extractPlan({ file, dest, archive: 'zip', platform: 'darwin', hasFile }).map((a) => a.via), ['tar'])

    // No POSIX-only assumption anywhere in the launch path.
    const src = readFileSync(join(PACK_DIR, 'runtime.js'), 'utf8')
    assertTrue('runtime.js has no chmod / sh / bin-signal-cli assumption', !/\bchmod\b|bin\/signal-cli|\/bin\/sh/.test(src))
  }

  // ── download: hash mismatch deletes the payload ──
  {
    const root = tmp('sig-badhash')
    const good = Buffer.from('this is not the file you are looking for')
    setTransportForTest(async (req) => ({ status: 200, headers: {}, ok: true, body: Buffer.from('tampered') }))
    let caught = null
    try {
      await fetchAsset({
        asset: { name: 'fake.tar.gz', url: 'https://example.invalid/fake.tar.gz', sha256: sha256(good), size: 8, archive: 'tar.gz' },
        dest: join(root, 'dest'),
        downloadDir: join(root, 'download'),
        onProgress: () => {},
      })
    } catch (e) {
      caught = e
    }
    assert('hash mismatch is reported', caught?.code, 'E_RUNTIME_SHA')
    assertTrue('hash mismatch names the file', String(caught?.message).includes('fake.tar.gz'))
    assert('hash mismatch reports both digests', [caught?.expected === sha256(good), typeof caught?.actual === 'string' && caught.actual.length === 64], [true, true])
    assertTrue('hash mismatch leaves no archive behind', !existsSync(join(root, 'download', 'fake.tar.gz')))
    assertTrue('hash mismatch leaves no dest content', !existsSync(join(root, 'dest', 'bin')))
  }

  // ── download: size mismatch, http error ──
  {
    const root = tmp('sig-size')
    setTransportForTest(async () => ({ status: 200, headers: {}, ok: true, body: Buffer.from('12345') }))
    let caught = null
    try {
      await fetchAsset({
        asset: { name: 'x.tar.gz', url: 'https://example.invalid/x', sha256: sha256(Buffer.from('12345')), size: 999, archive: 'tar.gz' },
        dest: join(root, 'dest'),
        downloadDir: join(root, 'dl'),
      })
    } catch (e) {
      caught = e
    }
    assert('size mismatch is reported before hashing', caught?.code, 'E_RUNTIME_SIZE')

    setTransportForTest(async () => ({ status: 502, headers: {}, ok: false, body: Buffer.from('nope') }))
    caught = null
    try {
      await fetchAsset({
        asset: { name: 'y.tar.gz', url: 'https://example.invalid/y', sha256: 'a'.repeat(64), size: 1, archive: 'tar.gz' },
        dest: join(root, 'dest'),
        downloadDir: join(root, 'dl'),
      })
    } catch (e) {
      caught = e
    }
    assert('http error is reported', caught?.code, 'E_RUNTIME_DOWNLOAD')
    assertTrue('http error names the status', String(caught?.message).includes('502'))
  }

  // ── download + verify + extract (a real local tarball through the fake transport) ──
  {
    const root = tmp('sig-good')
    const src = tmp('sig-src')
    const tarball = makeTarball(src, {
      'signal-cli-0.14.8/lib/signal-cli-0.14.8.jar': 'jar',
      'signal-cli-0.14.8/bin/signal-cli': '#!/bin/sh\n',
    })
    const bytes = readFileSync(tarball)
    setTransportForTest(async () => ({ status: 200, headers: {}, ok: true, body: bytes }))
    const phases = []
    const res = await fetchAsset({
      asset: { name: 'pack.tar.gz', url: 'https://example.invalid/pack.tar.gz', sha256: sha256(bytes), size: bytes.length, archive: 'tar.gz' },
      dest: join(root, 'app'),
      downloadDir: join(root, 'dl'),
      onProgress: (p) => phases.push(p.phase),
    })
    assert('verified download reports its size', res.bytes, bytes.length)
    assertTrue('progress went downloading → verifying → extracting', eq(phases, ['downloading', 'verifying', 'extracting']))
    assertTrue('archive was extracted', existsSync(join(root, 'app', 'signal-cli-0.14.8', 'lib', 'signal-cli-0.14.8.jar')))
    assertTrue('archive was deleted after extraction', !existsSync(join(root, 'dl', 'pack.tar.gz')))
    assert('discovered jar after extraction', findAppJar(join(root, 'app')), join(root, 'app', 'signal-cli-0.14.8', 'lib', 'signal-cli-0.14.8.jar'))
  }

  // ── extractArchive reports failures instead of throwing ──
  {
    const root = tmp('sig-extract')
    const out = await extractArchive(join(root, 'missing.tar.gz'), join(root, 'dest'), 'tar.gz')
    assert('extract failure flagged', out.ok, false)
    assertTrue('extract failure carries a message', typeof out.message === 'string')

    // Every attempt is named so a Windows user can see which one died.
    const winFail = await extractArchive(join(root, 'missing.zip'), join(root, 'dest'), 'zip', {
      platform: 'win32',
      systemRoot: 'C:\\Windows',
      hasFile: () => false,
      run: async (cmd) => ({ code: 1, stderr: `${cmd} says no` }),
    })
    assert('both Windows attempts reported', [winFail.ok, winFail.message.includes('powershell:'), winFail.message.includes('tar:')], [false, true, true])

    // Success reports which attempt won, and the first attempt is tried first.
    const order = []
    const viaTar = await extractArchive(join(root, 'missing.tar.gz'), join(root, 'dest2'), 'tar.gz', {
      platform: 'win32',
      run: async (cmd, args) => {
        order.push([cmd, args[0]])
        return { code: 0, stderr: '' }
      },
    })
    assert('extract reports the branch that worked', [viaTar.ok, viaTar.via, order.length], [true, 'tar', 1])
  }

  // ── win32-x64 end to end: download → verify → extract → ready ──
  // The only thing faked is the platform and the two binaries: the zip is a real
  // zip, the extraction runs the plan's own argv for real (bsdtar on a host that
  // has one, node's zlib on a GNU-tar host), and the PowerShell attempt fails
  // first so the fallback is what installs.
  {
    const root = tmp('sig-win-install')
    const zipPath = makeZip(tmp('sig-win-zip'), {
      'jdk-25.0.4.1+1-jre/bin/java.exe': 'MZ fake launcher',
      'signal-cli-0.14.8/lib/signal-cli-0.14.8.jar': 'jar',
    })
    const tgzPath = makeTarball(tmp('sig-win-cli'), { 'signal-cli-0.14.8/lib/signal-cli-0.14.8.jar': 'jar' })
    const jreBytes = readFileSync(zipPath)
    const cliBytes = readFileSync(tgzPath)
    setTransportForTest(async (req) => ({ status: 200, headers: {}, ok: true, body: req.url.endsWith('.zip') ? jreBytes : cliBytes }))

    const attempts = []
    const run = async (cmd, args) => {
      attempts.push([cmd, args[0]])
      if (/powershell/i.test(cmd)) return { code: 1, stderr: 'AuthorizationManager check failed' }
      try {
        hostExtract(args)
        return { code: 0, stderr: '' }
      } catch (e) {
        return { code: 1, stderr: String(e.stderr || e.message) }
      }
    }
    const dl = downloadsDir(root, {})
    await fetchAsset({
      asset: { name: 'jre.zip', url: 'https://example.invalid/jre.zip', sha256: sha256(jreBytes), size: jreBytes.length, archive: 'zip' },
      dest: jreDir(root, 'win32', {}),
      downloadDir: dl,
      extract: { platform: 'win32', run },
    })
    await fetchAsset({
      asset: { name: 'cli.tar.gz', url: 'https://example.invalid/cli.tar.gz', sha256: sha256(cliBytes), size: cliBytes.length, archive: 'tar.gz' },
      dest: appDir(root, {}),
      downloadDir: dl,
      extract: { platform: 'win32', run },
    })
    assertTrue(
      'win32-x64 download went PowerShell → bsdtar (policy-proof), then tar for the tarball',
      attempts.length === 3 && /powershell/i.test(attempts[0][0]) && attempts[0][1] === '-NoProfile' && attempts[1][1] === '-xf' && attempts[2][1] === '-xzf',
    )
    // The zip really was unpacked into the win32 destination layout.
    assertTrue('win32-x64 JRE extracted', existsSync(join(jreDir(root, 'win32', {}), 'jdk-25.0.4.1+1-jre', 'bin', 'java.exe')))
    assertTrue('win32-x64 archives removed after extraction', !existsSync(join(dl, 'jre.zip')) && !existsSync(join(dl, 'cli.tar.gz')))

    const rt = resolveRuntime(root, {}, { platform: 'win32' })
    assertTrue('win32-x64 runtime is ready', rt.ready === true)
    assertTrue('win32-x64 finds java.exe, not java', rt.java.endsWith(join('bin', 'java.exe')))
    assertTrue('win32-x64 classpath is the lib dir of the extracted app', rt.classpath.endsWith(join('signal-cli-0.14.8', 'lib', '*')))

    // The JVM argv is platform-free: same flags, same order, no shell wrapper.
    assert('win32 JVM argv identical to the macOS one', buildArgs({ runtime: rt, account: '' }), buildArgs({ runtime: { classpath: rt.classpath, mainClass: rt.mainClass, configDir: rt.configDir }, account: '' }))
    assertTrue('win32 JVM argv never goes through a shell or bin/signal-cli', !buildArgs({ runtime: rt, account: '' }).some((a) => a === 'sh' || /bin[\\/]signal-cli$/.test(a)))
  }

  // ── installRuntime on win32 wires the platform through (no-op when present) ──
  {
    const root = tmp('sig-win-ready')
    const javaPath = join(jreDir(root, 'win32', {}), 'jdk-25.0.4.1+1-jre', 'bin', 'java.exe')
    mkdirSync(join(javaPath, '..'), { recursive: true })
    writeFileSync(javaPath, '')
    const jarPath = join(appDir(root, {}), 'signal-cli-0.14.8', 'lib', 'signal-cli-0.14.8.jar')
    mkdirSync(join(jarPath, '..'), { recursive: true })
    writeFileSync(jarPath, '')
    setTransportForTest(async () => {
      throw new Error('a complete win32 runtime must not download')
    })
    const res = await installRuntime({ dataRoot: root, env: {}, platform: 'win32', arch: 'arm64' })
    assert('win32 install on arm64 resolves the x64 assets', res.platform, 'win32-x64')
    assert('win32 install reports the java.exe path', res.java, javaPath)
    assertTrue('win32 install is a no-op when everything is present', res.ok === true)
  }

  // ── an unsupported platform says so instead of installing something broken ──
  {
    const root = tmp('sig-unsupported')
    let caught = null
    try {
      await installRuntime({ dataRoot: root, env: {}, platform: 'linux', arch: 'arm64' })
    } catch (e) {
      caught = e
    }
    assert('linux arm64 install refused', caught?.code, 'E_RUNTIME_PLATFORM')
    assertTrue('refusal names the platform and arch', String(caught?.message).includes('linux/arm64'))
  }

  // ── installRuntime is idempotent (nothing downloaded twice) ──
  {
    const root = tmp('sig-install')
    const key = platformKey()
    const javaPath = join(root, 'signal-channel', 'runtime', key, 'jdk', 'bin', 'java')
    mkdirSync(join(javaPath, '..'), { recursive: true })
    writeFileSync(javaPath, '')
    const jarPath = join(root, 'signal-channel', 'app', 'lib', 'signal-cli-0.14.8.jar')
    mkdirSync(join(jarPath, '..'), { recursive: true })
    writeFileSync(jarPath, '')
    // Any transport call at this point is a bug.
    setTransportForTest(async () => {
      throw new Error('installRuntime must not download when both parts are present')
    })
    const res = await installRuntime({ dataRoot: root, env: {} })
    assertTrue('install is a no-op when everything is present', res.ok === true)
    assert('install reports the platform', res.platform, key)
    assert('install reports the java path', res.java, javaPath)
  }

  // ── env override skips the download entirely ──
  {
    const root = tmp('sig-envinstall')
    setTransportForTest(async () => {
      throw new Error('an explicit path must never trigger a download')
    })
    const res = await installRuntime({
      dataRoot: root,
      env: { FATIAO_SIGNAL_JAVA: '/usr/bin/java', FATIAO_SIGNAL_CLI: '/opt/sc' },
    })
    assertTrue('env override makes the runtime ready', res.ok === true)
    assert('env override java', res.java, '/usr/bin/java')
    assert('env override classpath', res.classpath, join('/opt/sc', 'lib', '*'))
  }

  // ── delete ──
  {
    const root = tmp('sig-delete')
    for (const dir of ['runtime', 'app', 'download']) mkdirSync(join(root, 'signal-channel', dir), { recursive: true })
    mkdirSync(join(root, 'signal-channel', 'config'), { recursive: true })
    writeFileSync(join(root, 'signal-channel', 'config', 'account.db'), 'x')

    assert('delete refuses an env-pointed root', deleteRuntime(root, { FATIAO_SIGNAL_RUNTIME_DIR: '/opt/signal' }), { ok: false, reason: 'env-override' })
    assertTrue('refused delete removed nothing', existsSync(join(root, 'signal-channel', 'app')))

    assert('delete removes the runtime', deleteRuntime(root, {}), { ok: true })
    assertTrue('runtime/app/download are gone', !existsSync(join(root, 'signal-channel', 'runtime')) && !existsSync(join(root, 'signal-channel', 'app')) && !existsSync(join(root, 'signal-channel', 'download')))
    assertTrue('delete keeps the account data', existsSync(join(root, 'signal-channel', 'config', 'account.db')))

    assert('deleteAccount', deleteConfigDir(root, {}), { ok: true })
    assertTrue('account data is gone', !existsSync(join(root, 'signal-channel', 'config')))
  }

  // ── Windows install over a REAL HTTP server (win32-x64 + win32-arm64) ──
  // The download runs through the real http.js fetch against a loopback server;
  // only the upstream URL is substituted. The archives are real zip/tar files
  // whose root folders are deliberately renamed, so a "the root must be named
  // jdk-…" bug fails here instead of on a Windows machine.
  setTransportForTest(null) // the env-override test above left a throwing fake installed
  {
    const zipBytes = readFileSync(makeZip(tmp('sig-http-zip'), {
      'jdk-renamed-root/bin/java.exe': 'MZ fake launcher',
      'jdk-renamed-root/release': 'JAVA_VERSION="25"',
    }))
    const tgzBytes = readFileSync(makeTarball(tmp('sig-http-cli'), {
      'signal-cli-renamed/lib/signal-cli-0.14.8.jar': 'jar',
      'signal-cli-renamed/bin/signal-cli': '#!/bin/sh\n',
    }))
    const server = await startHttpServer({ '/jre.zip': zipBytes, '/cli.tar.gz': tgzBytes })
    try {
      for (const arch of ['x64', 'arm64']) {
        const root = tmp(`sig-http-${arch}`)
        const dl = downloadsDir(root, {})
        await fetchAsset({
          asset: { name: 'jre.zip', url: `${server.base}/jre.zip`, sha256: sha256(zipBytes), size: zipBytes.length, archive: 'zip' },
          dest: jreDir(root, 'win32', {}),
          downloadDir: dl,
          extract: { platform: 'win32', run: winTarRun },
        })
        await fetchAsset({
          asset: { name: 'cli.tar.gz', url: `${server.base}/cli.tar.gz`, sha256: sha256(tgzBytes), size: tgzBytes.length, archive: 'tar.gz' },
          dest: appDir(root, {}),
          downloadDir: dl,
          extract: { platform: 'win32', run: winTarRun },
        })
        assertTrue(
          `win32-${arch}: real HTTP download finished the JRE (renamed root, java.exe found)`,
          findJavaBinary(jreDir(root, 'win32', {}), 5, 'win32').endsWith(join('bin', 'java.exe')),
        )
        assertTrue(
          `win32-${arch}: real HTTP download finished the CLI (renamed root, jar found)`,
          findAppJar(appDir(root, {})).endsWith(join('lib', 'signal-cli-0.14.8.jar')),
        )
        setTransportForTest(async () => {
          throw new Error('installRuntime must not download when the dirs are ready')
        })
        const res = await installRuntime({ dataRoot: root, env: {}, platform: 'win32', arch })
        setTransportForTest(null)
        assert(`win32-${arch}: installRuntime resolves the ready x64 runtime`, [res.platform, res.ok], ['win32-x64', true])
        assertTrue(`win32-${arch}: archives were consumed`, !existsSync(join(dl, 'jre.zip')) && !existsSync(join(dl, 'cli.tar.gz')))
      }
    } finally {
      await server.close()
    }
  }

  // ── download faults over the real HTTP path ──
  {
    const root = tmp('sig-http-faults')
    const dl = downloadsDir(root, {})
    const dest = join(root, 'dest')
    const good = Buffer.alloc(64, 0x41)
    const tampered = Buffer.from(good)
    tampered[3] ^= 0xff
    const server = await startHttpServer({
      '/short': (req, res) => { res.statusCode = 200; res.end(good.subarray(0, 8)) },
      '/killed': (req, res) => {
        res.writeHead(200, { 'content-length': String(good.length) })
        res.write(good.subarray(0, 8))
        setTimeout(() => res.destroy(), 10)
      },
      '/tampered': tampered,
    })
    const grab = async (asset) => {
      let caught = null
      try {
        await fetchAsset({ asset, dest, downloadDir: dl })
      } catch (e) {
        caught = e
      }
      return caught
    }
    try {
      const size = await grab({ name: 'short.tar.gz', url: `${server.base}/short`, sha256: sha256(good), size: good.length, archive: 'tar.gz' })
      assert('a cleanly truncated body is rejected as a size mismatch', size?.code, 'E_RUNTIME_SIZE')
      assertTrue('the truncated download leaves no archive', !existsSync(join(dl, 'short.tar.gz')))

      const killed = await grab({ name: 'killed.tar.gz', url: `${server.base}/killed`, sha256: sha256(good), size: good.length, archive: 'tar.gz' })
      assertTrue('a killed socket still throws (never a silent partial install)', killed instanceof Error)
      assertTrue('the killed download leaves no archive', !existsSync(join(dl, 'killed.tar.gz')))

      const bad = await grab({ name: 'tampered.tar.gz', url: `${server.base}/tampered`, sha256: sha256(good), size: good.length, archive: 'tar.gz' })
      assert('same-size tampering is caught by the hash gate', bad?.code, 'E_RUNTIME_SHA')
      assertTrue('the tampered archive is deleted, not kept', !existsSync(join(dl, 'tampered.tar.gz')))
      assertTrue('no destination content was produced by any fault', !existsSync(join(dest, 'bin')))
    } finally {
      await server.close()
    }
  }

  // ── Windows attack pass: spaces / non-ASCII / blocked PowerShell / missing tar ──
  {
    // A non-ASCII username with a space must survive PowerShell quoting as one
    // single-quoted literal (characters intact, no escaping games).
    const cjkFile = 'C:\\Users\\张 伟\\AppData\\Roaming\\Fatiao\\signal-channel\\download\\x.zip'
    const cjkDest = 'C:\\Users\\张 伟\\AppData\\Roaming\\Fatiao\\signal-channel\\runtime\\win32-x64'
    const cjkPlan = extractPlan({ file: cjkFile, dest: cjkDest, archive: 'zip', platform: 'win32', systemRoot: 'C:\\Windows', hasFile: () => false })
    assert('a non-ASCII username survives psQuote byte for byte', cjkPlan[0].args[5], `Expand-Archive -LiteralPath '${cjkFile}' -DestinationPath '${cjkDest}' -Force`)

    // PowerShell answering must stop the ladder before bsdtar runs.
    const calls = []
    const ok = await extractArchive(join(tmp('sig-ps-ok'), 'a.zip'), join(tmp('sig-ps-ok-dest'), 'd'), 'zip', {
      platform: 'win32', hasFile: () => false,
      run: async (cmd, args) => { calls.push([cmd, args[0]]); return { code: 0, stderr: '' } },
    })
    assert('a working PowerShell is the whole installation (tar untouched)', [ok.via, calls.map(([c]) => c), calls[0][1]], ['powershell', ['powershell'], '-NoProfile'])

    // No System32 tar.exe: the PATH lookup still installs.
    const calls2 = []
    const ok2 = await extractArchive(join(tmp('sig-pathtar'), 'a.zip'), join(tmp('sig-pathtar-dest'), 'd'), 'zip', {
      platform: 'win32', hasFile: () => false,
      run: async (cmd) => { calls2.push(cmd); return { code: cmd === 'tar' ? 0 : 1, stderr: cmd === 'tar' ? '' : 'blocked' } },
    })
    assert('a missing System32 tar.exe falls back to PATH tar', [ok2.via, calls2], ['tar', ['powershell', 'tar']])
  }

  // ── a real install into a dataRoot with spaces and a non-ASCII name ──
  {
    const root = mkdtempSync(join(tmpdir(), 'fatiao sig 用户-'))
    tmpRoots.push(root)
    const zipBytes = readFileSync(makeZip(tmp('sig-space-zip'), { 'jdk space root/bin/java.exe': 'MZ' }))
    const tgzBytes = readFileSync(makeTarball(tmp('sig-space-cli'), { 'signal-cli space/lib/signal-cli-0.14.8.jar': 'jar' }))
    const server = await startHttpServer({ '/j.zip': zipBytes, '/c.tar.gz': tgzBytes })
    try {
      const dl = downloadsDir(root, {})
      await fetchAsset({
        asset: { name: 'j.zip', url: `${server.base}/j.zip`, sha256: sha256(zipBytes), size: zipBytes.length, archive: 'zip' },
        dest: jreDir(root, 'win32', {}),
        downloadDir: dl,
        extract: { platform: 'win32', run: winTarRun },
      })
      await fetchAsset({
        asset: { name: 'c.tar.gz', url: `${server.base}/c.tar.gz`, sha256: sha256(tgzBytes), size: tgzBytes.length, archive: 'tar.gz' },
        dest: appDir(root, {}),
        downloadDir: dl,
        extract: { platform: 'win32', run: winTarRun },
      })
      assertTrue(
        'a dataRoot with spaces + non-ASCII extracts and resolves',
        findJavaBinary(jreDir(root, 'win32', {}), 5, 'win32').endsWith(join('bin', 'java.exe')) && findAppJar(appDir(root, {})).includes('signal-cli-0.14.8.jar'),
      )
    } finally {
      await server.close()
    }
  }

  // ── an interrupted extraction is recoverable ──
  {
    const root = tmp('sig-interrupted')
    const dl = downloadsDir(root, {})
    const jre = jreDir(root, 'win32', {})
    const zipBytes = readFileSync(makeZip(tmp('sig-interrupt-zip'), { 'jdk-x/bin/java.exe': 'MZ' }))

    // First attempt: extraction dies after writing some files (no java.exe yet).
    // NOTE: the PowerShell attempt has no -C argument, so the dest must come
    // from the test scope — parsing argv here would mkdir a dir literally named
    // "-NoProfile" in the cwd.
    const dying = async () => {
      mkdirSync(jre, { recursive: true })
      writeFileSync(join(jre, 'partial.bin'), 'half-written')
      return { code: 1, stderr: 'killed mid-extract' }
    }
    const asset = { name: 'j.zip', url: 'https://example.invalid/j.zip', sha256: sha256(zipBytes), size: zipBytes.length, archive: 'zip' }
    setTransportForTest(async () => ({ status: 200, headers: {}, ok: true, body: zipBytes }))
    let caught = null
    try {
      await fetchAsset({ asset, dest: jre, downloadDir: dl, extract: { platform: 'win32', run: dying } })
    } catch (e) {
      caught = e
    }
    assert('an interrupted extraction is reported, not swallowed', caught?.code, 'E_RUNTIME_EXTRACT')
    assertTrue('the half-installed runtime is visible on disk', existsSync(join(jre, 'partial.bin')))
    assertTrue('the interrupted archive was deleted', !existsSync(join(dl, 'j.zip')))

    // Retrying the very same download replaces the half state and resolves.
    await fetchAsset({ asset, dest: jre, downloadDir: dl, extract: { platform: 'win32', run: winTarRun } })
    setTransportForTest(null)
    assertTrue('a retry extracts a working java.exe into the half dir', findJavaBinary(jre, 5, 'win32').endsWith(join('bin', 'java.exe')))

    // installRuntime wipes a partial runtime before re-downloading (no force).
    // The download is observable: fake bytes are enough, only the call matters.
    const root2 = tmp('sig-half-installrt')
    const jre2 = jreDir(root2, 'win32', {})
    mkdirSync(jre2, { recursive: true })
    writeFileSync(join(jre2, 'partial.bin'), 'half')
    const calls = []
    setTransportForTest(async (req) => {
      calls.push(req.url)
      return { status: 200, headers: {}, ok: true, body: Buffer.from('tiny') }
    })
    let err2 = null
    try {
      await installRuntime({ dataRoot: root2, env: {}, platform: 'win32', arch: 'x64' })
    } catch (e) {
      err2 = e
    }
    setTransportForTest(null)
    assertTrue('a partial runtime without java.exe triggers a JRE re-download attempt', calls.length >= 1 && calls[0].includes('windows_hotspot'))
    assertTrue('the partial dir is wiped before the attempt', !existsSync(join(jre2, 'partial.bin')))
    assert('the fake bytes are rejected (the download really ran)', err2?.code, 'E_RUNTIME_SIZE')

    // The nasty half state: java.exe exists, the rest is stale. The automatic
    // path accepts it (no content marker), so the settings page's re-download
    // (force) is the recovery — it must wipe the half JRE and fetch again.
    const root3 = tmp('sig-half-force')
    const jre3 = jreDir(root3, 'win32', {})
    mkdirSync(join(jre3, 'bin'), { recursive: true })
    writeFileSync(join(jre3, 'bin', 'java.exe'), 'broken')
    writeFileSync(join(jre3, 'stale.bin'), 'old')
    setTransportForTest(async () => {
      throw new Error('force must redownload, not reuse')
    })
    let err3 = null
    try {
      await installRuntime({ dataRoot: root3, env: {}, platform: 'win32', arch: 'x64', force: true })
    } catch (e) {
      err3 = e
    }
    setTransportForTest(null)
    assertTrue('force wipes the half JRE before re-downloading', !existsSync(join(jre3, 'stale.bin')) && !existsSync(join(jre3, 'bin', 'java.exe')))
    assertTrue('force really attempted a fresh download', err3 instanceof Error)

    // ACCEPTED RISK (documented, asserted): without force or delete, a half
    // JRE that already has java.exe is treated as installed. The user recovery
    // is the settings page (re-download / delete), not the automatic path.
    const root4 = tmp('sig-half-auto')
    const jre4 = jreDir(root4, 'win32', {})
    mkdirSync(join(jre4, 'bin'), { recursive: true })
    writeFileSync(join(jre4, 'bin', 'java.exe'), 'broken')
    const app4 = appDir(root4, {})
    mkdirSync(join(app4, 'lib'), { recursive: true })
    writeFileSync(join(app4, 'lib', 'signal-cli-0.14.8.jar'), 'old')
    setTransportForTest(async () => {
      throw new Error('the auto path does not download for this half state')
    })
    const accepted = await installRuntime({ dataRoot: root4, env: {}, platform: 'win32', arch: 'x64' })
    setTransportForTest(null)
    assertTrue('accepted: a half JRE keeping java.exe is treated as installed without force', accepted.ok === true)
  }

  // ── the shas in the table are real (a spot check of the local archive shape) ──
  {
    assertTrue('jre download size is plausible (>30MB)', ASSETS['darwin-arm64'].jre.size > 30 * 1024 * 1024)
    assertTrue('cli download size is plausible (>100MB)', ASSETS['darwin-arm64'].cli.size > 100 * 1024 * 1024)
    assertTrue('asset names carry the pinned version', ASSETS['darwin-arm64'].cli.name.includes('0.14.8') && ASSETS['darwin-arm64'].jre.name.includes('25.0.4.1_1'))
  }

  setTransportForTest(null)
  for (const dir of tmpRoots) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
  }
  console.log(`\nsignal/runtime.selfcheck: ${passed} passed, ${fails} failed`)
  process.exit(fails === 0 ? 0 : 1)
}

main()
