#!/usr/bin/env node
// stage-node.selfcheck.mjs — proves stage-node.mjs is fail-closed without touching
// the network: the verifier must accept a tree whose bytes match the receipt and
// reject any drift (missing binary, flipped byte, unlisted file), and the CLI must
// refuse unknown platforms / nothing-staged state.
//
//   1. --list exits 0 and names all four platform targets.
//   2. unknown --platform exits non-zero (both stage and --verify).
//   3. --verify on an empty --out exits non-zero.
//   4. fabricated win32 tree:
//        - receipt matching the bytes      -> verify 0
//        - one byte flipped                -> verify 1
//        - node.exe missing                -> verify 1
//        - an extra file not in the receipt-> verify 1
//        - receipt.distSha256 tampered     -> verify 1
// Fixtures are mkdtemp(<tmp>/fatiao-stage-node-…), removed in a finally (repo convention).
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, symlinkSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const STAGE = join(HERE, 'stage-node.mjs')
const PLATFORMS = ['win32-x64', 'win32-arm64', 'darwin-arm64', 'linux-x64']
const WIN_X64_SHA = '2b0ff57b049cda1bbcea2240eec20467018713c1efe1f7360c2681859b90ed71'
const LINUX_X64_SHA = 'df450af89261115ef9f9e3830c3eeb2cc9213b63c720b1af623cb5dcbe2e02de'

let failures = 0
const ok = (msg) => console.log(`  ok   ${msg}`)
const fail = (msg) => {
  failures++
  console.log(`  FAIL ${msg}`)
}
const assert = (cond, msg) => (cond ? ok(msg) : fail(msg))

function run(args, env = {}) {
  return spawnSync(process.execPath, [STAGE, ...args], {
    encoding: 'utf8',
    // Fabricated trees hold fake binaries; the exec smoke would fail on them. It is
    // exercised separately by the real staging path / real-machine verification.
    env: { ...process.env, FATIAO_STAGE_SKIP_EXEC_SMOKE: '1', ...env },
  })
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

/** Fabricate a minimal but verify-clean staged tree under <out>/<platform>. */
async function fabricate(out, platform = 'win32-x64') {
  const dir = join(out, platform)
  const nodeDir = join(dir, 'node')
  await mkdir(nodeDir, { recursive: true })
  if (platform.startsWith('win32-')) {
    await writeFile(join(nodeDir, 'node.exe'), 'MZ fake node binary\n')
    await writeFile(join(nodeDir, 'npm.cmd'), '@echo off\n')
    await mkdir(join(nodeDir, 'node_modules', 'npm'), { recursive: true })
    await writeFile(join(nodeDir, 'node_modules', 'npm', 'package.json'), '{"name":"npm"}\n')
  } else {
    // posix shape: bin/node + a RELATIVE bin/npm symlink (the exact shape the
    // 2026-10-09 darwin rewrite broke), with the target inside the tree.
    await mkdir(join(nodeDir, 'bin'), { recursive: true })
    await mkdir(join(nodeDir, 'lib', 'node_modules', 'npm', 'bin'), { recursive: true })
    await writeFile(join(nodeDir, 'bin', 'node'), '#!/bin/sh\necho fake\n')
    await writeFile(join(nodeDir, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), '// fake npm')
    await symlink('../lib/node_modules/npm/bin/npm-cli.js', join(nodeDir, 'bin', 'npm'))
  }
  const rels = (await walkFiles(nodeDir)).sort()
  const files = {}
  for (const rel of rels) {
    const p = join(nodeDir, rel)
    files[rel] = { bytes: readFileSync(p).length, sha256: await sha256File(p) }
  }
  const tag = platform.replace(/^win32-/, 'win-')
  const ext = platform.startsWith('win32') ? 'zip' : platform === 'linux-x64' ? 'tar.xz' : 'tar.gz'
  const pins = { 'win32-x64': WIN_X64_SHA, 'linux-x64': LINUX_X64_SHA }
  const receipt = {
    schemaVersion: 1,
    script: 'stage-node.mjs',
    scriptVersion: 'selfcheck-fixture',
    platform,
    version: '22.23.3',
    distFile: `node-v22.23.3-${tag}.${ext}`,
    // The verifier pins distSha256 to the table; only platforms whose pin exists here
    // (win32-x64 in 4a–4e; linux-x64 in the symlink-audit cases) carry it.
    distSha256: pins[platform],
    source: { kind: 'fixture', url: 'https://example.invalid/fixture' },
    stagedAt: new Date().toISOString(),
    fileCount: rels.length,
    totalBytes: Object.values(files).reduce((n, m) => n + m.bytes, 0),
    files,
  }
  await writeFile(join(dir, 'receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`)
  return { dir, nodeDir, receiptPath: join(dir, 'receipt.json') }
}

const work = await mkdtemp(join(tmpdir(), 'fatiao-stage-node-selfcheck-'))
try {
  // 1. --list
  {
    const r = run(['--list'])
    assert(r.status === 0, `--list exits 0 (got ${r.status})`)
    const missing = PLATFORMS.filter((p) => !(r.stdout ?? '').includes(p))
    assert(missing.length === 0, `--list names every platform (missing: ${missing.join(', ') || 'none'})`)
  }

  // 2. unknown platform refused on both paths
  {
    const stage = run(['--platform', 'plan9-sparc'])
    assert(stage.status !== 0, 'unknown --platform exits non-zero for staging')
    const verify = run(['--verify', '--platform', 'plan9-sparc', '--out', join(work, 'x')])
    assert(verify.status !== 0, 'unknown --platform exits non-zero for --verify')
  }

  // 3. --verify on empty out
  {
    const empty = join(work, 'empty')
    await mkdir(empty, { recursive: true })
    const r = run(['--verify', '--platform', 'win32-x64', '--out', empty])
    assert(r.status !== 0, '--verify on nothing-staged exits non-zero')
    assert(/not staged|missing/i.test(`${r.stdout}${r.stderr}`), '--verify says why it failed')
  }

  // 4a. clean fabricated tree verifies
  {
    const out = join(work, 'clean')
    await fabricate(out)
    const r = run(['--verify', '--platform', 'win32-x64', '--out', out])
    assert(r.status === 0, `clean fixture verifies (exit ${r.status}: ${(r.stdout + r.stderr).trim().split('\n').pop()})`)
  }

  // 4b. flipped byte → fail
  {
    const out = join(work, 'flip')
    const { nodeDir } = await fabricate(out)
    const f = join(nodeDir, 'node_modules', 'npm', 'package.json')
    await writeFile(f, '{"name":"npm","tampered":true}\n')
    const r = run(['--verify', '--platform', 'win32-x64', '--out', out])
    assert(r.status !== 0, 'one flipped byte fails --verify')
    assert(/mismatch/i.test(`${r.stdout}${r.stderr}`), 'flipped byte is reported as a sha256 mismatch')
  }

  // 4c. missing binary → fail
  {
    const out = join(work, 'nobin')
    const { nodeDir } = await fabricate(out)
    await rm(join(nodeDir, 'node.exe'))
    const r = run(['--verify', '--platform', 'win32-x64', '--out', out])
    assert(r.status !== 0, 'missing node.exe fails --verify')
  }

  // 4d. unlisted extra file → fail
  {
    const out = join(work, 'extra')
    const { nodeDir } = await fabricate(out)
    await writeFile(join(nodeDir, 'stowaway.txt'), 'not in receipt\n')
    const r = run(['--verify', '--platform', 'win32-x64', '--out', out])
    assert(r.status !== 0, 'unlisted extra file fails --verify (receipt must be exhaustive)')
  }

  // 4e. receipt distSha256 tampered → fail
  {
    const out = join(work, 'badpin')
    const { receiptPath } = await fabricate(out)
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'))
    receipt.distSha256 = '00'.repeat(32)
    await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`)
    const r = run(['--verify', '--platform', 'win32-x64', '--out', out])
    assert(r.status !== 0, 'receipt.distSha256 != pinned table fails --verify')
  }

  // 4f. staging refuses without --platform
  {
    const r = run([])
    assert(r.status !== 0 && /--platform/.test(`${r.stdout}${r.stderr}`), 'bare invocation asks for --platform')
  }

  // 5. posix symlink audit (2026-10-09 darwin bug: cp rewrote bin/npm to an absolute
  //    path into the deleted staging temp dir → runnable node + dangling npm).
  {
    // 5a. clean posix tree w/ RELATIVE bin/npm symlink verifies
    {
      const out = join(work, 'posix-clean')
      await fabricate(out, 'linux-x64')
      const r = run(['--verify', '--platform', 'linux-x64', '--out', out])
      assert(r.status === 0, `posix tree with relative bin/npm symlink verifies (exit ${r.status}: ${(r.stdout + r.stderr).trim().split('\n').pop()})`)
    }
    // 5b. absolute link (the rewrite) → fail with the symlink reason
    {
      const out = join(work, 'posix-abs')
      const { nodeDir } = await fabricate(out, 'linux-x64')
      await rm(join(nodeDir, 'bin', 'npm'))
      await symlink('/private/tmp/fatiao-node-stage-DEAD/unpack/node-v22.23.3-darwin-arm64/lib/node_modules/npm/bin/npm-cli.js', join(nodeDir, 'bin', 'npm'))
      const r = run(['--verify', '--platform', 'linux-x64', '--out', out])
      assert(r.status !== 0, 'absolute bin/npm symlink fails --verify')
      assert(/symlink/i.test(`${r.stdout}${r.stderr}`), 'absolute symlink is reported as a bad symlink')
    }
    // 5c. relative-but-dangling link → fail
    {
      const out = join(work, 'posix-dangling')
      const { nodeDir } = await fabricate(out, 'linux-x64')
      await rm(join(nodeDir, 'bin', 'npm'))
      await symlink('../lib/node_modules/npm/bin/GONE.js', join(nodeDir, 'bin', 'npm'))
      const r = run(['--verify', '--platform', 'linux-x64', '--out', out])
      assert(r.status !== 0, 'dangling relative bin/npm symlink fails --verify')
    }
  }
} finally {
  await rm(work, { recursive: true, force: true })
}

console.log(`\nstage-node.selfcheck: ${failures ? `${failures} FAILURE(S)` : 'all passed'}`)
process.exit(failures ? 1 : 0)
