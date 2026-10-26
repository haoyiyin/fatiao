// verify-bundled-payloads.mjs — fail-closed gate for packs that only work with
// their payload present.
//
// Why this exists: the app package copies resources/plugins/** as-is. The heavy
// payloads (models, runtime, wheels, drivers) are gitignored and historically
// lived only in the workshop item, so the app shipped a hollow 1 MB shell and the
// plugin could not work until a ~900 MB subscription finished (or it quietly
// fetched everything from the internet). A packaging run that forgets to
// materialise the payload would look successful and ship the same broken state —
// so refuse to build instead.
//
//   node apps/desktop/scripts/verify-bundled-payloads.mjs           # check the repo tree
//   node apps/desktop/scripts/verify-bundled-payloads.mjs --dir <packaged resources dir>
//   node apps/desktop/scripts/verify-bundled-payloads.mjs --platform win32-x64
//
// One payload is NOT a plugin pack and is checked as its own entry: the Office engine tree
// (`resources/office/<platform>/`, staged by stage-office-engine.mjs). It is an extraResources
// entry and would otherwise ship hollow.
//
// Same for the managed-Node toolchain (`resources/toolchain/<platform>/`, staged by
// stage-node.mjs): it rides as extraResources and the host copies it into <userData>/toolchain
// at first workspace open. A build that forgot to stage it would silently regress ARM Windows
// to the old "the sandbox installs node itself" dead end, so it is gated here too.
//
// Exit 0 = every declared payload is present, 1 = something is missing.

import { createHash } from 'node:crypto'
import { closeSync, createReadStream, existsSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkEngineHelper } from './lib/payloadExecBits.mjs'
import { arm64OfficeProblems } from './lib/packagingGates.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..', '..', '..')

const argDir = process.argv.indexOf('--dir')
const root = argDir >= 0 ? process.argv[argDir + 1] : join(REPO, 'apps', 'desktop', 'resources', 'plugins')
const argPlatformIdx = process.argv.indexOf('--platform')
const argPlatform = argPlatformIdx >= 0 ? process.argv[argPlatformIdx + 1] : process.env.FATIAO_OFFICE_PLATFORM

// The Office engine payload (stage-office-engine.mjs) is not a plugin: it is a
// per-platform package tree copied straight into the installer by extraResources
// → <resources>/office/<platform>/. Same contract as the plugin packs above —
// a build that forgot to stage it must fail here, not ship a hollow engine.
// `engine` = the npm package actually staged; only linux-x64 differs (it ships
// the wasm payload under its own platform id).
const OFFICE_PLATFORMS = {
  'win32-x64': 'win32-x64',
  'win32-arm64': 'win32-arm64',
  'darwin-arm64': 'darwin-arm64',
  'darwin-x64': 'darwin-x64',
  'linux-x64': 'wasm',
  wasm: 'wasm',
}
const ENGINE_PREFIX = '@deepseek-ai/libreoffice-kit'
const officeRoot = argDir >= 0 ? join(dirname(root), 'office') : join(REPO, 'apps', 'desktop', 'resources', 'office')

// The managed-Node toolchain (stage-node.mjs) — a per-platform extracted node tree the
// installer ships and the host copies locally (no network, no tar, no privilege).
const TOOLCHAIN_PLATFORMS = { 'win32-x64': 1, 'win32-arm64': 1, 'darwin-arm64': 1, 'linux-x64': 1 }
const toolchainRoot =
  argDir >= 0 ? join(dirname(root), 'toolchain') : join(REPO, 'apps', 'desktop', 'resources', 'toolchain')

// freeai's Bun runtime (stage-bun.mjs) — bundled INSIDE the pack because the zen free
// tier only answers Bun's TLS fingerprint. One binary per platform, ~85–110 MB, plus a
// receipt.json with bytes + sha256. A pack without it cannot chat at all, so a build that
// forgot to stage it must fail here rather than ship and 503 on every request.
const BUN_PLATFORMS = { 'win32-x64': 1, 'win32-arm64': 1, 'darwin-arm64': 1, 'darwin-x64': 1, 'linux-x64': 1 }
const bunRoot = join(root, 'freeai', 'vendor', 'bun')
/** Hand-written engine launchers live here (not a payload platform) — see officePlatforms(). */
const ENGINE_BIN_DIR = 'bin'
const readFileText = (p) => readFileSync(p, 'utf8')

function sha256File(file) {
  return new Promise((res, rej) => {
    const h = createHash('sha256')
    createReadStream(file).on('data', (d) => h.update(d)).on('error', rej).on('end', () => res(h.digest('hex')))
  })
}

function walkFiles(root, rel = '', out = []) {
  for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) walkFiles(root, r, out)
    else if (e.isFile()) out.push(r)
  }
  return out
}

/**
 * Which platform directories to check. An explicit --platform (or
 * FATIAO_OFFICE_PLATFORM) is authoritative — the packaging scripts pass the
 * one they are about to build. Otherwise every staged platform is verified so a
 * manual run cannot pass by finding an unrelated target staged.
 */
function officePlatforms() {
  if (argPlatform) {
    if (!OFFICE_PLATFORMS[argPlatform]) return { error: `unknown --platform "${argPlatform}" (accepted: ${Object.keys(OFFICE_PLATFORMS).join(', ')})`, list: [] }
    return { list: [argPlatform] }
  }
  if (!existsSync(officeRoot)) return { list: [] }
  // `office/bin` 放的是手写启动器（dsoffice / dsoffice.cmd，P1-C3），不是 payload：
  // 按平台去门禁它只会误报「receipt.json missing / @deepseek-ai/libreoffice-kit-undefined」，
  // 进而让 package:* 脚本在打包前就红。启动器的存在性另有断言守（officeEngineStage.selfcheck）。
  return {
    list: readdirSync(officeRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== ENGINE_BIN_DIR)
      .map((d) => d.name)
      .sort(),
  }
}

/**
 * Read an .asar archive's directory table (P1-C4 gate: the kit must NOT be in the app bundle).
 * Hand-rolled rather than importing @electron/asar, which is only a transitive dependency of
 * electron-builder — a packaging gate must not depend on a package manager's dedupe luck.
 * Layout: u32 pickle size | u32 header size | <header pickle: u32 json length | JSON | padding>.
 * The JSON is located by its braces rather than by an offset, so padding/alignment changes cannot
 * silently produce a truncated read (which would parse-fail and disable the check).
 * Returns null when the layout is not recognised; the caller then reports a fact instead of
 * failing, so a future asar format change degrades to "not checked" instead of a false alarm.
 */
function readAsarFiles(asarPath) {
  let fd
  try {
    fd = openSync(asarPath, 'r')
    const prefix = Buffer.alloc(8)
    readSync(fd, prefix, 0, 8, 0)
    const headerLen = prefix.readUInt32LE(4)
    if (!headerLen || headerLen > 256 * 1024 * 1024) return null
    const buf = Buffer.alloc(headerLen)
    if (readSync(fd, buf, 0, headerLen, 8) !== headerLen) return null
    const start = buf.indexOf('{')
    const end = buf.lastIndexOf('}')
    if (start < 0 || end <= start) return null
    const parsed = JSON.parse(buf.subarray(start, end + 1).toString('utf8'))
    return parsed && parsed.files ? parsed.files : null
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

async function checkOffice(platform) {
  const problems = []
  const dir = join(officeRoot, platform)
  const engine = OFFICE_PLATFORMS[platform]
  const name = `${ENGINE_PREFIX}-${engine}`
  const facts = []
  if (platform === 'win32-arm64' && existsSync(dir)) {
    problems.push(...arm64OfficeProblems(walkFiles(dir)))
  }
  if (!existsSync(dir)) {
    problems.push(`not staged — run: node apps/desktop/scripts/stage-office-engine.mjs --platform ${platform}`)
  } else {
    const receiptPath = join(dir, 'receipt.json')
    let receipt
    if (!existsSync(receiptPath)) {
      problems.push('receipt.json missing (the staged tree was not produced by stage-office-engine.mjs)')
    } else {
      try {
        receipt = JSON.parse(readFileText(receiptPath))
      } catch (e) {
        problems.push(`receipt.json is not valid JSON (${e.message})`)
      }
    }
    const pkgDir = join(dir, 'node_modules', name)
    const manifestPath = join(pkgDir, 'prebuilds.json')
    if (!existsSync(join(pkgDir, 'package.json'))) problems.push(`payload missing node_modules/${name}/package.json`)
    if (!existsSync(manifestPath)) problems.push(`payload missing node_modules/${name}/prebuilds.json`)
    // MPL-2.0: the licence texts and the corresponding source ride along.
    for (const req of ['licenses', 'sources']) {
      if (!existsSync(join(pkgDir, req))) problems.push(`MPL-2.0 obligation: node_modules/${name}/${req}/ missing`)
    }
    if (receipt) {
      if (receipt.schemaVersion !== 1) problems.push(`receipt.schemaVersion ${receipt.schemaVersion} != 1`)
      if (receipt.platform !== platform) problems.push(`receipt.platform "${receipt.platform}" != "${platform}"`)
      if (receipt.engineTarget !== engine) problems.push(`receipt.engineTarget "${receipt.engineTarget}" != "${engine}"`)
      if (receipt.enginePackage !== name) problems.push(`receipt.enginePackage "${receipt.enginePackage}" != "${name}"`)
      if (typeof receipt.enginePackageVersion !== 'string') problems.push('receipt.enginePackageVersion missing')
      if (typeof receipt.stagedAt !== 'string' || Number.isNaN(Date.parse(receipt.stagedAt))) problems.push('receipt.stagedAt missing/not a date')
      if (typeof receipt.scriptVersion !== 'string') problems.push('receipt.scriptVersion missing')
      if (typeof receipt.enginePackageVersion === 'string' && typeof receipt.kitVersion === 'string' && receipt.enginePackageVersion !== receipt.kitVersion) {
        problems.push(`engine ${receipt.enginePackageVersion} != kit ${receipt.kitVersion}`)
      }
    }
    if (existsSync(manifestPath)) {
      let manifest
      try {
        manifest = JSON.parse(readFileText(manifestPath))
      } catch (e) {
        problems.push(`prebuilds.json is not valid JSON (${e.message})`)
      }
      if (manifest) {
        if (manifest.schemaVersion !== 1 || manifest.status !== 'built' || manifest.platform !== engine) {
          problems.push(`prebuilds.json is not a built ${engine} engine (status ${manifest.status}, platform ${manifest.platform})`)
        }
        const listed = Object.keys(manifest.files ?? {})
        if (!listed.length) problems.push('prebuilds.json.files is empty')
        let missing = 0
        let mismatched = 0
        let firstBad = ''
        for (const rel of listed) {
          const p = join(pkgDir, rel)
          if (!existsSync(p)) {
            missing++
            if (!firstBad) firstBad = `missing ${rel}`
            continue
          }
          const got = await sha256File(p)
          const receiptHash = receipt?.files?.[rel]
          if (got !== manifest.files[rel] || (receiptHash !== undefined && got !== receiptHash)) {
            mismatched++
            if (!firstBad) firstBad = `sha256 mismatch ${rel}`
          }
        }
        if (missing) problems.push(`${missing} file(s) named in prebuilds.json are absent (${firstBad})`)
        if (mismatched) problems.push(`${mismatched} file(s) do not match prebuilds.json/receipt sha256 (${firstBad})`)
        const onDisk = walkFiles(pkgDir)
        if (!problems.length) {
          const bytes = onDisk.reduce((n, f) => n + statSync(join(pkgDir, f)).size, 0)
          let longest = ''
          for (const f of onDisk) {
            const rel = `${platform}/node_modules/${name}/${f}`
            if (rel.length > longest.length) longest = rel
          }
          facts.push(`${listed.length} files, ${(bytes / 1048576).toFixed(1)} MiB, receipt+prebuilds sha256 verified, longest path ${longest.length} chars`)
        }
      }
    }
    // P1-C4: the kit BODY and its runtime dependency closure must ride in the same staged tree.
    // The launcher runs <dir>/node_modules/@deepseek-ai/libreoffice-kit/lib/cli.js and the host
    // loads .../lib/index.js by absolute path; every ESM import they make resolves inside this
    // tree. An engine payload without the closure is exactly the "works in the repo, not in an
    // install" state this gate exists to catch, so it is verified file-by-file against the receipt.
    const kitDirName = 'node_modules/@deepseek-ai/libreoffice-kit'
    const kitDir = join(dir, kitDirName)
    if (!existsSync(join(kitDir, 'lib', 'cli.js'))) problems.push(`payload missing ${kitDirName}/lib/cli.js (the staged kit the launcher runs)`)
    if (!existsSync(join(kitDir, 'lib', 'index.js'))) problems.push(`payload missing ${kitDirName}/lib/index.js (the kit the host loads)`)
    if (!existsSync(join(kitDir, 'package.json'))) problems.push(`payload missing ${kitDirName}/package.json`)

    // The native helper must be executable where the OS needs it. macOS arm64 is a shipped target
    // (Steam), and a mode lost anywhere between staging and the user's machine becomes EACCES inside
    // posix_spawn — the app then reports E_OFFICE_ENGINE for every conversion, with no symptom on the
    // build machine (its own copy keeps the bit). Read from the file on disk, never from the receipt.
    const helper = checkEngineHelper(platform, pkgDir, walkFiles(pkgDir))
    problems.push(...helper.problems)
    facts.push(...helper.facts)
    if (receipt) {
      const closure = receipt.runtimeClosure
      if (!closure || typeof closure !== 'object') {
        problems.push('receipt.runtimeClosure missing — the tree was staged by an older stage-office-engine.mjs')
      } else {
        const pkgs = Object.keys(closure.packages ?? {})
        if (!pkgs.length) problems.push('receipt.runtimeClosure.packages is empty')
        for (const pkgName of pkgs) {
          if (!existsSync(join(dir, 'node_modules', pkgName, 'package.json'))) {
            problems.push(`runtime closure package missing: node_modules/${pkgName}/package.json`)
          }
        }
        const files = Object.entries(closure.files ?? {})
        if (!files.length) problems.push('receipt.runtimeClosure.files is empty')
        let closureBad = 0
        let closureFirstBad = ''
        for (const [rel, hash] of files) {
          const p = join(dir, 'node_modules', rel)
          if (!existsSync(p)) {
            closureBad++
            if (!closureFirstBad) closureFirstBad = `missing ${rel}`
            continue
          }
          if ((await sha256File(p)) !== hash) {
            closureBad++
            if (!closureFirstBad) closureFirstBad = `sha256 mismatch ${rel}`
          }
        }
        if (closureBad) problems.push(`${closureBad} runtime-closure file(s) missing/mismatched (${closureFirstBad})`)
        const licenseDir = join(dir, closure.licensesDir ?? 'licenses')
        const licenseCount = existsSync(licenseDir) ? readdirSync(licenseDir).length : 0
        if (!licenseCount) problems.push('runtime closure license texts missing (licenses/ is absent or empty)')
        if (!problems.length) facts.push(`${pkgs.length} kit/closure package(s), ${files.length} files hash-verified, ${licenseCount} license text(s)`)
      }
    }

    // P1-C4, the other half of "exactly one copy": the kit must NOT also sit inside app.asar.
    // Two copies resolve differently in different environments (the asar one cannot reach the
    // staged closure, and vice versa) — that divergence IS the bug this change removes, so the
    // gate refuses a build that reintroduces it.
    const resourcesRoot = dirname(officeRoot)
    const asarPath = join(resourcesRoot, 'app.asar')
    if (existsSync(asarPath)) {
      const files = readAsarFiles(asarPath)
      if (!files) {
        facts.push('app.asar directory table unreadable — kit-absence NOT checked here')
      } else {
        const bundled = files.node_modules && files.node_modules.files ? files.node_modules.files : {}
        if ('@deepseek-ai' in bundled) {
          problems.push('app.asar STILL contains node_modules/@deepseek-ai — the kit must ship only in the staged office tree (remove its asarUnpack/files inclusion)')
        }
        const unpacked = join(resourcesRoot, 'app.asar.unpacked', 'node_modules', '@deepseek-ai')
        if (existsSync(unpacked)) problems.push(`app.asar.unpacked still holds @deepseek-ai (${unpacked}) — a second copy of the kit`)
        if (!problems.length) facts.push('app.asar holds no @deepseek-ai copy')
      }
    }
  }
  return { problems, facts }
}

/**
 * Symlink audit for a staged tree: every link must be RELATIVE, inside the tree, and
 * resolve. The 2026-10-09 darwin bug shipped bin/npm|npx|corepack rewritten to absolute
 * paths into the (deleted) build temp dir — node ran, npm dangled, and the workspace probe
 * said npm-missing forever. Windows payloads have no links; callers skip them.
 */
function badSymlinks(root, rel = '', out = []) {
  for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name
    const p = join(root, r)
    if (e.isSymbolicLink()) {
      let target
      try {
        target = readlinkSync(p)
      } catch {
        out.push(`${r}: unreadable link`)
        continue
      }
      if (isAbsolute(target)) {
        out.push(`${r}: absolute → ${target}`)
        continue
      }
      const resolved = resolve(dirname(p), target)
      const inside = resolved === root || resolved.startsWith(root.endsWith(sep) ? root : root + sep)
      if (!inside) out.push(`${r}: escapes tree → ${target}`)
      else if (!existsSync(resolved)) out.push(`${r}: dangling → ${target}`)
    } else if (e.isDirectory()) {
      badSymlinks(root, r, out)
    }
  }
  return out
}

/**
 * Managed-Node toolchain gate: `<resources>/toolchain/<platform>/` must hold a staged,
 * receipt-verified `node/` tree, or packaging stops. The runtime (nodeProvision.ts)
 * copies this tree into `<userData>/toolchain` when the slides workspace opens on a
 * machine without a usable node — the payload IS the fix for ARM Windows, so a
 * build that forgot `stage-node.mjs` must fail here.
 */
async function checkToolchain(platform) {
  const problems = []
  const facts = []
  const dir = join(toolchainRoot, platform)
  if (!existsSync(dir)) {
    problems.push(`not staged — run: node apps/desktop/scripts/stage-node.mjs --platform ${platform}`)
    return { problems, facts }
  }
  const receiptPath = join(dir, 'receipt.json')
  let receipt
  if (!existsSync(receiptPath)) {
    problems.push('receipt.json missing (the staged tree was not produced by stage-node.mjs)')
  } else {
    try {
      receipt = JSON.parse(readFileText(receiptPath))
    } catch (e) {
      problems.push(`receipt.json is not valid JSON (${e.message})`)
    }
  }
  const nodeDir = join(dir, 'node')
  if (!existsSync(nodeDir)) problems.push('payload missing node/ (extracted tree)')
  if (existsSync(nodeDir)) {
    if (platform.startsWith('win32-')) {
      if (!existsSync(join(nodeDir, 'node.exe'))) problems.push('payload missing node/node.exe')
      if (!existsSync(join(nodeDir, 'npm.cmd'))) problems.push('payload missing node/npm.cmd')
    } else {
      if (!existsSync(join(nodeDir, 'bin', 'node'))) problems.push('payload missing node/bin/node')
      if (!existsSync(join(nodeDir, 'bin', 'npm'))) problems.push('payload missing node/bin/npm')
      // Symlink audit (posix): the 2026-10-09 darwin bug shipped bin/npm|npx|corepack as
      // ABSOLUTE links into the deleted build temp dir — node ran, npm dangled. A payload
      // with a bad link must never ship.
      const bad = badSymlinks(nodeDir)
      if (bad.length) problems.push(`${bad.length} bad symlink(s): ${bad.slice(0, 3).join('; ')}`)
    }
  }
  if (receipt) {
    if (receipt.schemaVersion !== 1) problems.push(`receipt.schemaVersion ${receipt.schemaVersion} != 1`)
    if (receipt.platform !== platform) problems.push(`receipt.platform "${receipt.platform}" != "${platform}"`)
    if (typeof receipt.version !== 'string' || !receipt.version) problems.push('receipt.version missing')
    if (typeof receipt.distSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(receipt.distSha256)) problems.push('receipt.distSha256 missing/not a sha256')
    if (typeof receipt.stagedAt !== 'string' || Number.isNaN(Date.parse(receipt.stagedAt))) problems.push('receipt.stagedAt missing/not a date')
    if (typeof receipt.scriptVersion !== 'string') problems.push('receipt.scriptVersion missing')
    const files = receipt.files
    if (!files || typeof files !== 'object' || !Object.keys(files).length) {
      problems.push('receipt.files is empty')
    } else if (existsSync(nodeDir)) {
      let bad = 0
      let firstBad = ''
      for (const [rel, meta] of Object.entries(files)) {
        const p = join(nodeDir, rel)
        if (!existsSync(p)) {
          bad++
          if (!firstBad) firstBad = `missing ${rel}`
          continue
        }
        const got = await sha256File(p)
        if (statSync(p).size !== meta.bytes || got !== meta.sha256) {
          bad++
          if (!firstBad) firstBad = `sha256 mismatch ${rel}`
        }
      }
      if (bad) problems.push(`${bad} staged file(s) missing/mismatched (${firstBad})`)
      const onDisk = new Set(walkFiles(nodeDir))
      const extra = [...onDisk].filter((r) => !files[r])
      if (extra.length) problems.push(`${extra.length} file(s) on disk not in receipt (${extra.slice(0, 3).join(', ')})`)
      if (!problems.length) {
        const bytes = Object.values(files).reduce((n, m) => n + m.bytes, 0)
        facts.push(`node ${receipt.version}, ${Object.keys(files).length} files, ${(bytes / 1048576).toFixed(1)} MiB, receipt sha256 verified`)
      }
    }
  }
  return { problems, facts }
}
/**
 * freeai Bun gate: `<pack>/vendor/bun/<platform>/bun[.exe]` + its receipt must be a
 * staged, hash-verified runtime. freeai serves chat from a Bun child because the zen
 * free tier only answers Bun's TLS fingerprint (see the pack's PLUGIN.md §0); without
 * the payload the pack answers 503 on every request, so a build that forgot
 * `stage-bun.mjs` must stop here.
 */
async function checkBun(platform) {
  const problems = []
  const facts = []
  const dir = join(bunRoot, platform)
  const exe = platform.startsWith('win32') ? 'bun.exe' : 'bun'
  const bin = join(dir, exe)
  if (!existsSync(dir)) {
    problems.push(`not staged — run: node apps/desktop/scripts/stage-bun.mjs --platform ${platform}`)
    return { problems, facts }
  }
  if (!existsSync(bin)) problems.push(`payload missing ${exe}`)
  const receiptPath = join(dir, 'receipt.json')
  let receipt
  if (!existsSync(receiptPath)) {
    problems.push('receipt.json missing (the staged tree was not produced by stage-bun.mjs)')
  } else {
    try {
      receipt = JSON.parse(readFileText(receiptPath))
    } catch (e) {
      problems.push(`receipt.json is not valid JSON (${e.message})`)
    }
  }
  if (receipt && existsSync(bin)) {
    if (receipt.schemaVersion !== 1) problems.push(`receipt.schemaVersion ${receipt.schemaVersion} != 1`)
    if (typeof receipt.bunVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(receipt.bunVersion)) problems.push('receipt.bunVersion missing')
    if (typeof receipt.tarballSha512 !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(receipt.tarballSha512)) problems.push('receipt.tarballSha512 missing')
    if (typeof receipt.stagedAt !== 'string' || Number.isNaN(Date.parse(receipt.stagedAt))) problems.push('receipt.stagedAt missing/not a date')
    const meta = receipt.files?.[exe]
    if (!meta) {
      problems.push(`receipt.files has no ${exe}`)
    } else {
      const bytes = statSync(bin).size
      const got = await sha256File(bin)
      if (bytes !== meta.bytes) problems.push(`${exe} is ${bytes} bytes, receipt says ${meta.bytes}`)
      if (got !== meta.sha256) problems.push(`${exe} sha256 mismatch (receipt ${String(meta.sha256).slice(0, 12)}…)`)
      // A Bun this small cannot be a real runtime — catches a truncated download.
      if (bytes < 40 * 1024 * 1024) problems.push(`${exe} is only ${(bytes / 1048576).toFixed(1)} MiB (truncated?)`)
      const onDisk = new Set(walkFiles(dir))
      const extra = [...onDisk].filter((r) => r !== 'receipt.json' && !receipt.files[r])
      if (extra.length) problems.push(`${extra.length} file(s) on disk not in receipt (${extra.slice(0, 3).join(', ')})`)
      if (!problems.length) facts.push(`bun ${receipt.bunVersion}, ${(bytes / 1048576).toFixed(1)} MiB, receipt sha256 verified`)
    }
  }
  return { problems, facts }
}

const office = officePlatforms()
const officeRows = []
if (office.error) {
  officeRows.push({ platform: '--platform', problems: [office.error] })
} else if (!office.list.length) {
  officeRows.push({ platform: '(any)', problems: [`no engine staged under ${officeRoot} — run: node apps/desktop/scripts/stage-office-engine.mjs --platform win32-x64`] })
} else {
  for (const platform of office.list) officeRows.push({ platform, ...(await checkOffice(platform)) })
}

// Managed-Node toolchain rows (stage-node.mjs). `--platform` is authoritative when
// given (the packaging scripts pass the target they are about to build); otherwise
// every platform directory present on disk is verified so a manual run cannot pass
// by finding an unrelated target staged.
const toolchainRows = []
{
  let targets
  if (argPlatform) {
    if (!TOOLCHAIN_PLATFORMS[argPlatform]) {
      toolchainRows.push({ platform: '--platform', problems: [`unknown --platform "${argPlatform}" (accepted: ${Object.keys(TOOLCHAIN_PLATFORMS).join(', ')})`] })
    } else {
      targets = [argPlatform]
    }
  } else if (existsSync(toolchainRoot)) {
    targets = readdirSync(toolchainRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
      .map((d) => d.name)
      .sort()
  }
  if (targets) {
    for (const platform of targets) {
      if (!TOOLCHAIN_PLATFORMS[platform]) {
        toolchainRows.push({ platform, problems: [`unknown staged toolchain platform "${platform}" — did stage-node.mjs learn a new id?`] })
        continue
      }
      toolchainRows.push({ platform, ...(await checkToolchain(platform)) })
    }
  }
}

// freeai Bun rows (stage-bun.mjs). Same rule: --platform is authoritative when given,
// otherwise every staged target is verified. Nothing staged at all is a FAIL, because
// freeai cannot chat without it.
const bunRows = []
{
  let targets
  if (argPlatform) {
    if (!BUN_PLATFORMS[argPlatform]) {
      bunRows.push({ platform: '--platform', problems: [`unknown --platform "${argPlatform}" (accepted: ${Object.keys(BUN_PLATFORMS).join(', ')})`] })
    } else {
      targets = [argPlatform]
    }
  } else if (existsSync(bunRoot)) {
    targets = readdirSync(bunRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
      .map((d) => d.name)
      .sort()
  }
  if (!targets || !targets.length) {
    bunRows.push({ platform: '(any)', problems: ['no Bun staged under the freeai pack — run: node apps/desktop/scripts/stage-bun.mjs --platform win32-x64'] })
  } else {
    for (const platform of targets) {
      if (!BUN_PLATFORMS[platform]) {
        bunRows.push({ platform, problems: [`unknown staged Bun platform "${platform}" — did stage-bun.mjs learn a new id?`] })
        continue
      }
      bunRows.push({ platform, ...(await checkBun(platform)) })
    }
  }
}


/**
 * Each entry lists what a pack needs before it can work with no network at all.
 * `anyOf` = at least one of these must exist (platform variants), `allOf` = all must.
 */
const REQUIRED = {
  'voice-input': {
    why: 'offline speech-to-text: whisper weights + the bundled transformers.js / onnxruntime-web runtime',
    allOf: [
      'models/base',
      'vendor/transformers/transformers.min.js',
      'vendor/transformers/ort-wasm-simd-threaded.jsep.mjs',
      'vendor/transformers/ort-wasm-simd-threaded.jsep.wasm',
    ],
  },
  'computer-use': {
    why: 'the desktop driver binary (otherwise it is fetched from the internet on first use)',
    minFiles: { vendor: 1 },
  },
  // knowledge moved BACK into the installer on 2026-10-04 (pure-Node rewrite, user decision):
  // its local inference payload (onnxruntime-node + tokenizers + the embedding model) rides in
  // the pack so it works offline with no Python/venv. A missing payload means a silently broken
  // knowledge pack, so it must fail packaging here.
  knowledge: {
    why: 'offline local inference: onnxruntime-node + tokenizers + the embedding model + OCR/ASR payloads + the permissive wasm audio codecs, all in-pack (no Python/venv)',
    allOf: [
      'vendor/onnxruntime-node',
      'vendor/onnxruntime-common',
      'vendor/tokenizers',
      'vendor/ocr',
      'vendor/whisper',
      // brief #6: permissive-only codecs (mp3/flac/ogg). A missing set silently breaks audio
      // ingest, so it must fail packaging here rather than at runtime.
      'vendor/node_modules/@audio/decode-wav',
      'vendor/node_modules/libflacjs',
      'vendor/node_modules/minimp3-wasm',
      'vendor/node_modules/stb-vorbis',
    ],
    anyOf: ['vendor/embeddinggemma-300m'],
    minFiles: { vendor: 1 },
  },
}

// ddgs also left the bundle on 2026-10-02 (see crawl4ai / cf-publish above): the
// multi-engine search it used to provide now ships as the `web-search` skill, and the pack stays
// reachable through its workshop item for anyone who wants the offline Python runtime.

// crawl4ai / cf-publish were REMOVED from REQUIRED on 2026-10-02 (user decision):
// they no longer ship in the installer, so their payloads are no longer a packaging prerequisite.
// They live in the working tree and are delivered through their workshop items instead.
// (knowledge was removed then too, but moved BACK on 2026-10-04 — see its entry above.)

let failed = 0
let workerMissing = false
const rows = []
for (const [slug, spec] of Object.entries(REQUIRED)) {
  const dir = join(root, slug)
  const problems = []
  if (!existsSync(dir)) {
    problems.push('pack directory missing')
  } else {
    for (const rel of spec.allOf ?? []) if (!existsSync(join(dir, rel))) problems.push(`missing ${rel}`)
    if (spec.anyOf && !spec.anyOf.some((rel) => existsSync(join(dir, rel)))) {
      problems.push(`none of ${spec.anyOf.join(' | ')}`)
    }
    for (const [sub, min] of Object.entries(spec.minFiles ?? {})) {
      const p = join(dir, sub)
      const n = existsSync(p) ? readdirSync(p).length : 0
      if (n < min) problems.push(`${sub}/ has ${n} entries, needs >= ${min}`)
    }
    // a payload directory that exists but is empty is the failure mode this guards
    for (const sub of Object.keys(spec.minFiles ?? {})) {
      const p = join(dir, sub)
      if (existsSync(p) && statSync(p).isDirectory()) {
        // recursive: vendor/ nests one level per platform
        const bytes = (function walk(dir) {
          return readdirSync(dir).reduce((sum, f) => {
            const child = join(dir, f)
            return sum + (statSync(child).isDirectory() ? walk(child) : statSync(child).size)
          }, 0)
        })(p)
        if (bytes < 1024) problems.push(`${sub}/ holds ${bytes} bytes`)
      }
    }
  }
  rows.push({ slug, problems })
  if (problems.length) failed++
}

const width = Math.max(...rows.map((r) => r.slug.length))
for (const { slug, problems } of rows) {
  console.log(`  ${problems.length ? 'FAIL' : 'ok  '} ${slug.padEnd(width)}  ${problems.join('; ') || REQUIRED[slug].why}`)
}

// Office engine (per-platform payload tree, not a plugin pack).
const officeFailed = officeRows.filter((r) => r.problems.length).length
failed += officeFailed
const officeWidth = Math.max(6, ...officeRows.map((r) => r.platform.length))
for (const { platform, problems, facts } of officeRows) {
  console.log(`  ${problems.length ? 'FAIL' : 'ok  '} ${`office/${platform}`.padEnd(officeWidth + 7)}  ${problems.join('; ') || facts.join('; ')}`)
}

// Managed-Node toolchain (per-platform payload tree, not a plugin pack).
const toolchainFailed = toolchainRows.filter((r) => r.problems.length).length
failed += toolchainFailed
const toolchainWidth = Math.max(9, ...toolchainRows.map((r) => r.platform.length))
for (const { platform, problems, facts } of toolchainRows) {
  console.log(`  ${problems.length ? 'FAIL' : 'ok  '} ${`toolchain/${platform}`.padEnd(toolchainWidth + 10)}  ${problems.join('; ') || facts.join('; ')}`)
}

// freeai Bun runtime (per-platform binary inside the pack).
const bunFailed = bunRows.filter((r) => r.problems.length).length
failed += bunFailed
const bunWidth = Math.max(6, ...bunRows.map((r) => r.platform.length))
for (const { platform, problems, facts } of bunRows) {
  console.log(`  ${problems.length ? 'FAIL' : 'ok  '} ${`freeai-bun/${platform}`.padEnd(bunWidth + 11)}  ${problems.join('; ') || facts.join('; ')}`)
}

console.log(`\nverify-bundled-payloads: ${rows.length - (failed - officeFailed - toolchainFailed - bunFailed)}/${rows.length} plugin packs, ${officeRows.length - officeFailed}/${officeRows.length} office engine platform(s), ${toolchainRows.length - toolchainFailed}/${toolchainRows.length} node toolchain platform(s), ${bunRows.length - bunFailed}/${bunRows.length} freeai bun platform(s) (root: ${root})`)
if (failed) {
  console.log('Packaging aborted: run the payload staging step (see AGENTS.md, "真随包") before building.')
}
// The sandboxed agent runs out of this single-file bundle. electron-vite's production
// build empties out/, so a package built without re-running the worker build ships an
// app whose agent cannot start ("agentWorker.js not found").
if (argDir >= 0) {
  const candidates = [
    join(root, '..', 'app.asar.unpacked', 'out', 'main', 'agentWorker.js'), // packaged tree
    join(root, '..', '..', '..', 'out', 'main', 'agentWorker.js'), // repo (apps/desktop/out)
  ]
  if (!candidates.some((p) => existsSync(p))) {
    console.log(`  FAIL worker        agentWorker.js missing near ${root} - run the worker build before packaging`)
    workerMissing = true
  } else {
    console.log('  ok   worker        agentWorker.js')
  }
}
process.exit(failed || workerMissing ? 1 : 0)
