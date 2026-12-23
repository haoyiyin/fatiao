#!/usr/bin/env node
// stage-node.mjs — materialise the managed-Node payload into
// apps/desktop/resources/toolchain/<platform>/node/ so the installer can ship it
// (electron-builder extraResources → <resources>/toolchain/<platform>) and so
// verify-bundled-payloads.mjs can gate a build that forgot this step.
//
// WHY THIS EXISTS
// The slides workspace needs Node.js on ARM Windows, where the sandbox cannot
// install anything (Low-IL token + fsJail write roots). nodeProvision.ts used to
// download node at runtime (nodejs.org → npmmirror failover); downloads are not
// reliable enough, so the payload now ships INSIDE the installer in extracted
// form and the runtime only copies it locally (no network, no tar, no privilege).
// This script is the ONLY place a download is legitimate; `nodeProvision.ts`
// contains no code that reaches the network for the bundled tier.
//
// LAYOUT
//   resources/toolchain/<platform>/node/   — extracted dist contents
//     win32-*:  node.exe + npm.cmd + node_modules/  (zip top dir flattened)
//     posix:    bin/node + bin/npm + lib/…          (tarball top dir flattened)
//   resources/toolchain/<platform>/receipt.json — written here, hash-verified
//     by --verify and by verify-bundled-payloads.mjs.
//
// The flattened shape matches managedNodePaths() in nodeProvision.ts:
//   win32: <root>/node/node.exe    posix: <root>/node/bin/node
// so the runtime copies <resources>/toolchain/<platform>/node → <userData>/toolchain/node.
//
//   node apps/desktop/scripts/stage-node.mjs --list
//   node apps/desktop/scripts/stage-node.mjs --platform win32-x64
//   node apps/desktop/scripts/stage-node.mjs --platform win32-x64 --out /tmp/tc
//   node apps/desktop/scripts/stage-node.mjs --verify --platform win32-x64
//
// Exit 0 = staged + every staged byte hash-verified (or --verify clean). The build
// directory is a sibling of the destination and is only renamed into place at the
// very end — a failed run never leaves a half-staged payload.

import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readlinkSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_VERSION = '1.0.0'
const HERE = dirname(fileURLToPath(import.meta.url))
const APP = resolve(HERE, '..')
const REPO = resolve(APP, '..', '..')
const DEFAULT_OUT = join(APP, 'resources', 'toolchain')

const NODE_VERSION = '22.23.3'
const DIST_BASE = 'https://nodejs.org/dist'
const MIRROR_BASE = 'https://registry.npmmirror.com/-/binary/node'

// distTag: nodejs.org directory suffix per staged platform id.
const PLATFORMS = {
  'win32-x64': { tag: 'win-x64', ext: 'zip', sha256: '2b0ff57b049cda1bbcea2240eec20467018713c1efe1f7360c2681859b90ed71' },
  'win32-arm64': { tag: 'win-arm64', ext: 'zip', sha256: '33dad22e4cef5ee8f9fbb1b0d037fdacd0e56d12a4580f0d63f68b894deab535' },
  'darwin-arm64': { tag: 'darwin-arm64', ext: 'tar.gz', sha256: '23b25245dcfb9af7262f8ff142e9e2e0af025368117329e7a7458a51e5922f53' },
  'linux-x64': { tag: 'linux-x64', ext: 'tar.xz', sha256: 'df450af89261115ef9f9e3830c3eeb2cc9213b63c720b1af623cb5dcbe2e02de' },
}

const argv = process.argv.slice(2)
function arg(name) {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}
const flag = (name) => argv.includes(name)

function die(msg) {
  console.error(`stage-node: ${msg}`)
  process.exit(1)
}

function distFileName(platform) {
  const p = PLATFORMS[platform]
  return `node-v${NODE_VERSION}-${p.tag}.${p.ext}`
}

function distUrls(platform) {
  const file = distFileName(platform)
  return [`${DIST_BASE}/v${NODE_VERSION}/${file}`, `${MIRROR_BASE}/v${NODE_VERSION}/${file}`]
}

function isWin(platform) {
  return platform.startsWith('win32-')
}

async function sha256File(file) {
  const h = createHash('sha256')
  await new Promise((res, rej) => {
    createReadStream(file).on('data', (d) => h.update(d)).on('error', rej).on('end', res)
  })
  return h.digest('hex')
}

async function walkFiles(root, rel = '', out = []) {
  for (const e of await readdir(join(root, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) await walkFiles(root, r, out)
    else if (e.isFile()) out.push(r)
  }
  return out
}

async function downloadTo(url, dest) {
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} for ${url}`)
  const buf = Buffer.from(await res.arrayBuffer())
  if (!buf.length) throw new Error(`empty body for ${url}`)
  await writeFile(dest, buf)
}

function tarExtract(archive, dir) {
  // System32 bsdtar handles .zip too; never Expand-Archive / 7za here.
  // GNU tar (linux) cannot read .zip — fall back to `unzip` for the zip case so a
  // cross-stage of win32 payloads on a linux build host still works.
  const flags = archive.endsWith('.zip') ? '-xf' : archive.endsWith('.tar.xz') ? '-xJf' : '-xzf'
  const attempts = []
  const r = spawnSync('tar', [flags, archive, '-C', dir], { encoding: 'utf8' })
  if (r.status === 0) return
  attempts.push(`tar: ${r.error ? r.error.message : (r.stderr || '').trim()}`)
  if (archive.endsWith('.zip')) {
    const u = spawnSync('unzip', ['-oq', archive, '-d', dir], { encoding: 'utf8' })
    if (u.status === 0) return
    attempts.push(`unzip: ${u.error ? u.error.message : (u.stderr || '').trim()}`)
  }
  throw new Error(`extract failed (${archive.split('/').pop()}): ${attempts.join(' | ')}`)
}

/**
 * Symlink audit: every link in the staged tree must be RELATIVE, stay inside the tree, and
 * resolve. The posix dist's bin/npm|npx|corepack are relative links; the 2026-10-09
 * darwin-arm64 bug was exactly a rewritten absolute link into the build temp dir (dangling
 * after staging) — the runtime probe then reported npm-missing forever. Absolute/escaping/
 * dangling links fail here so a broken payload can never be published or shipped.
 */
async function findBadSymlinks(root, rel = '', out = []) {
  for (const e of await readdir(join(root, rel), { withFileTypes: true })) {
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
      if (relative(resolve(root), resolved).startsWith('..')) {
        out.push(`${r}: escapes tree → ${target}`)
        continue
      }
      if (!existsSync(resolved)) out.push(`${r}: dangling → ${target}`)
    } else if (e.isDirectory()) {
      await findBadSymlinks(root, r, out)
    }
  }
  return out
}

/** Staged payload runs only where the host OS and CPU architecture both match the target platform. */
function hostCanExec(platform) {
  const host = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
  const [targetOs, targetArch] = platform.split('-')
  return host === targetOs && process.arch === targetArch
}

/** Exec smoke: prove the staged node — and, posix, npm THROUGH ITS SYMLINK — actually runs. */
function execSmoke(platform, nodeDir, problems, facts) {
  const nodeBin = isWin(platform) ? join(nodeDir, 'node.exe') : join(nodeDir, 'bin', 'node')
  try {
    const r = spawnSync(nodeBin, ['-v'], { encoding: 'utf8', timeout: 30_000 })
    const v = (r.stdout || '').trim()
    if (r.status !== 0 || !/^v\d+\./.test(v)) {
      problems.push(`exec smoke: node did not run (status=${r.status}${r.error ? `, ${r.error.message}` : ''}, ${(r.stderr || '').trim().slice(0, 120)})`)
      return
    }
    facts.push(`exec smoke: node ${v}`)
    if (isWin(platform)) return
    // The exact 2026-10-09 bug shape: node fine, npm a rewritten absolute link → dangles.
    const npmBin = join(nodeDir, 'bin', 'npm')
    const rr = spawnSync(npmBin, ['-v'], {
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, PATH: `${join(nodeDir, 'bin')}:${process.env.PATH ?? ''}` },
    })
    const nv = (rr.stdout || '').trim()
    if (rr.status !== 0 || !/^\d+\.\d+\./.test(nv)) {
      problems.push(`exec smoke: npm did not run through its symlink (status=${rr.status}${rr.error ? `, ${rr.error.message}` : ''}, ${(rr.stderr || '').trim().slice(0, 120)})`)
    } else {
      facts.push(`exec smoke: npm ${nv}`)
    }
  } catch (e) {
    problems.push(`exec smoke threw: ${e.message}`)
  }
}

async function verifyStaged(platform, dir) {
  const problems = []
  const facts = []
  const nodeDir = join(dir, 'node')
  const receiptPath = join(dir, 'receipt.json')
  if (!existsSync(nodeDir)) problems.push(`node/ missing (not staged — run: node apps/desktop/scripts/stage-node.mjs --platform ${platform})`)
  let receipt
  if (!existsSync(receiptPath)) {
    problems.push('receipt.json missing (the staged tree was not produced by stage-node.mjs)')
  } else {
    try {
      receipt = JSON.parse(await readFile(receiptPath, 'utf8'))
    } catch (e) {
      problems.push(`receipt.json is not valid JSON (${e.message})`)
    }
  }
  // Binary presence per kernel layout (matches managedNodePaths()).
  if (existsSync(nodeDir)) {
    if (isWin(platform)) {
      if (!existsSync(join(nodeDir, 'node.exe'))) problems.push('payload missing node/node.exe')
      if (!existsSync(join(nodeDir, 'npm.cmd'))) problems.push('payload missing node/npm.cmd')
    } else {
      if (!existsSync(join(nodeDir, 'bin', 'node'))) problems.push('payload missing node/bin/node')
      if (!existsSync(join(nodeDir, 'bin', 'npm'))) problems.push('payload missing node/bin/npm')
    }
    // Symlink audit: posix dists carry relative bin links; an absolute/escaping/dangling
    // link is the rewritten-by-cp failure the 2026-10-09 darwin bug shipped. Windows zips
    // have no links, so the audit is posix-only.
    if (!isWin(platform)) {
      const badLinks = await findBadSymlinks(nodeDir)
      if (badLinks.length) problems.push(`${badLinks.length} bad symlink(s): ${badLinks.slice(0, 3).join('; ')}`)
    }
    // Exec smoke on host-platform payloads (skipped via env in portable selfchecks).
    if (hostCanExec(platform) && process.env.FATIAO_STAGE_SKIP_EXEC_SMOKE !== '1') {
      execSmoke(platform, nodeDir, problems, facts)
    }
  }
  if (receipt) {
    if (receipt.schemaVersion !== 1) problems.push(`receipt.schemaVersion ${receipt.schemaVersion} != 1`)
    if (receipt.platform !== platform) problems.push(`receipt.platform "${receipt.platform}" != "${platform}"`)
    if (receipt.version !== NODE_VERSION) problems.push(`receipt.version "${receipt.version}" != "${NODE_VERSION}"`)
    if (receipt.distFile !== distFileName(platform)) problems.push(`receipt.distFile "${receipt.distFile}" != "${distFileName(platform)}"`)
    if (receipt.distSha256 !== PLATFORMS[platform].sha256) problems.push('receipt.distSha256 does not match the pinned table')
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
        const bytes = (await stat(p)).size
        const got = await sha256File(p)
        if (bytes !== meta.bytes || got !== meta.sha256) {
          bad++
          if (!firstBad) firstBad = `sha256 mismatch ${rel}`
        }
      }
      if (bad) problems.push(`${bad} staged file(s) missing/mismatched (${firstBad})`)
      const onDisk = new Set(await walkFiles(nodeDir))
      const extra = [...onDisk].filter((r) => !files[r])
      if (extra.length) problems.push(`${extra.length} file(s) on disk not in receipt (${extra.slice(0, 3).join(', ')})`)
      if (!problems.length) {
        const bytes = Object.values(files).reduce((n, m) => n + m.bytes, 0)
        facts.push(`${Object.keys(files).length} files, ${(bytes / 1048576).toFixed(1)} MiB, receipt sha256 verified`)
      }
    }
  }
  return { problems, facts, receipt }
}

async function stage({ platform, out, fresh }) {
  if (!PLATFORMS[platform]) die(`unknown --platform "${platform}" (accepted: ${Object.keys(PLATFORMS).join(', ')})`)
  const pin = PLATFORMS[platform]
  const file = distFileName(platform)
  const dest = join(out, platform)

  // Idempotent fast path: a tree that already verifies is left alone.
  if (!fresh && existsSync(join(dest, 'receipt.json')) && existsSync(join(dest, 'node'))) {
    const v = await verifyStaged(platform, dest)
    if (!v.problems.length) {
      console.log(`stage-node: ${platform} already staged (${v.facts.join('; ')}) — cached`)
      return
    }
    console.log(`stage-node: ${platform} receipt present but stale (${v.problems[0]}); re-staging`)
  }

  await mkdir(out, { recursive: true })
  const work = await mkdtemp(join(tmpdir(), 'fatiao-node-stage-'))
  const buildDir = await mkdtemp(join(out, `.stage-${platform}-`))
  let published = false
  try {
    const archive = join(work, file)
    let sourceUrl = ''
    let sourceKind = ''
    let downloaded = false
    for (const [i, url] of distUrls(platform).entries()) {
      try {
        await downloadTo(url, archive)
        sourceUrl = url
        sourceKind = i === 0 ? 'nodejs.org' : 'npmmirror'
        downloaded = true
        break
      } catch (e) {
        console.warn(`stage-node: download failed (${url}): ${e.message}`)
      }
    }
    if (!downloaded) throw new Error(`download failed: ${file} (tried nodejs.org + mirror)`)
    const got = await sha256File(archive)
    if (got !== pin.sha256) {
      throw new Error(`sha256 mismatch for ${file}\n  expected ${pin.sha256}\n  got      ${got}`)
    }
    const unpack = join(work, 'unpack')
    await mkdir(unpack, { recursive: true })
    tarExtract(archive, unpack)
    const tops = (await readdir(unpack)).filter((n) => n.startsWith(`node-v${NODE_VERSION}-`))
    if (tops.length !== 1) throw new Error(`expected one node-v${NODE_VERSION}-* top dir, found ${tops.length}`)
    const nodeDst = join(buildDir, 'node')
    await mkdir(nodeDst, { recursive: true })
    // verbatimSymlinks: posix dists carry bin/npm|npx|corepack as RELATIVE links into their own
    // tree (bin/npm -> ../lib/node_modules/npm/bin/npm-cli.js). The default cp rewrites the link
    // TEXT to an absolute path into the (soon deleted) staging temp dir — 2026-10-09 darwin-arm64:
    // the shipped payload then had a runnable node and a dangling npm, so the workspace probe said
    // npm-missing on a healthy machine. Keep link text verbatim; verifyStaged audits it below.
    await cp(join(unpack, tops[0]), nodeDst, { recursive: true, force: true, verbatimSymlinks: true })

    const rels = await walkFiles(nodeDst)
    if (!rels.length) throw new Error('extracted payload is empty')
    const files = {}
    let total = 0
    for (const rel of rels.sort()) {
      const p = join(nodeDst, rel)
      const bytes = (await stat(p)).size
      files[rel] = { bytes, sha256: await sha256File(p) }
      total += bytes
    }
    const receipt = {
      schemaVersion: 1,
      script: 'stage-node.mjs',
      scriptVersion: SCRIPT_VERSION,
      platform,
      version: NODE_VERSION,
      distFile: file,
      distSha256: pin.sha256,
      source: { kind: sourceKind, url: sourceUrl },
      stagedAt: new Date().toISOString(),
      fileCount: rels.length,
      totalBytes: total,
      files,
    }
    await writeFile(join(buildDir, 'receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`)

    // Fail-closed before publish: re-verify the tree just written.
    const check = await verifyStaged(platform, buildDir)
    if (check.problems.length) throw new Error(`self-verify failed:\n  - ${check.problems.join('\n  - ')}`)

    if (existsSync(dest)) await rm(dest, { recursive: true, force: true })
    await rename(buildDir, dest)
    published = true
    console.log(`stage-node: ${platform} → ${relative(REPO, dest) || dest}`)
    console.log(`  source        ${sourceKind} (${sourceUrl})`)
    console.log(`  files         ${rels.length} (${(total / 1048576).toFixed(1)} MiB, extracted, sha256 verified)`)
    console.log(`  receipt       ${join(relative(REPO, dest) || dest, 'receipt.json')}`)
  } finally {
    if (!published) await rm(buildDir, { recursive: true, force: true })
    await rm(work, { recursive: true, force: true })
  }
}

function list() {
  console.log('accepted --platform targets:\n')
  for (const [platform, pin] of Object.entries(PLATFORMS)) {
    const file = distFileName(platform)
    const staged = existsSync(join(DEFAULT_OUT, platform, 'node')) ? 'staged' : 'not staged'
    console.log(`  ${platform.padEnd(13)} ${file.padEnd(38)} sha256 ${pin.sha256}  [${staged}]`)
    console.log(`      ${DIST_BASE}/v${NODE_VERSION}/${file}`)
  }
}

if (flag('--list')) {
  list()
  process.exit(0)
}
if (flag('--verify')) {
  const out = resolve(arg('--out') ?? DEFAULT_OUT)
  const only = arg('--platform')
  const targets = only ? [only] : Object.keys(PLATFORMS).filter((p) => existsSync(join(out, p)))
  if (!targets.length) die(`nothing staged under ${out} — run: node apps/desktop/scripts/stage-node.mjs --platform win32-x64`)
  let failed = 0
  for (const platform of targets) {
    if (!PLATFORMS[platform]) die(`unknown --platform "${platform}" (accepted: ${Object.keys(PLATFORMS).join(', ')})`)
    const { problems, facts } = await verifyStaged(platform, join(out, platform))
    console.log(`  ${problems.length ? 'FAIL' : 'ok  '} toolchain/${platform}  ${problems.join('; ') || facts.join('; ')}`)
    if (problems.length) failed++
  }
  console.log(`\nstage-node --verify: ${targets.length - failed}/${targets.length} platform(s)`)
  process.exit(failed ? 1 : 0)
}
{
  const rawPlatform = arg('--platform')
  if (!rawPlatform) die('missing --platform (use --list for accepted targets)')
  const out = resolve(arg('--out') ?? DEFAULT_OUT)
  try {
    await stage({ platform: rawPlatform, out, fresh: flag('--fresh') })
  } catch (err) {
    console.error(`stage-node: FAILED\n  ${err.message}`)
    process.exit(1)
  }
}
