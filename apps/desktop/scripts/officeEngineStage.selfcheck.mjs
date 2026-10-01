#!/usr/bin/env node
// officeEngineStage.selfcheck.mjs — proves stage-office-engine.mjs is fail-closed
// and that what it publishes is a *working* engine tree, not just a directory of
// bytes.
//
//   1. fake payloads (no network, no real engine):
//        - sha256 mismatch vs prebuilds.json        -> non-zero, nothing published
//        - file listed in prebuilds.json is absent  -> non-zero, nothing published
//        - a staged path over the 240-char budget   -> non-zero, nothing published
//      ("nothing published" = <out>/<target> absent AND no .stage-* build dir left)
//   2. the real win32-x64 package (from node_modules when installed, else the npm
//      registry) staged for real: receipt.json, licenses/, sources/ and
//      prebuilds.json all present, and every manifest hash re-verified off disk.
//   3. the real linux-x64 package (the wasm payload; Linux ships wasm) staged and
//      then *executed*: the staged layout is rebuilt as a node_modules tree, the
//      kit's own resolver (require.resolve('@deepseek-ai/libreoffice-kit-wasm/package.json'))
//      must land inside it, and a handcrafted .docx must render to a real %PDF-.
//      Also pins the linux-x64 -> wasm directory/package split.
//
// Fixtures are mkdtemp(<tmp>/fatiao-…), removed in a finally (repo convention).
// Requires the @deepseek-ai/libreoffice-kit optional platform packages to be
// installed (pnpm installs every supportedArchitecture). If the registry is
// unreachable and they are missing, this FAILS rather than skipping — a silent
// skip here is how a broken package ships.

import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import JSZip from 'jszip'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..', '..', '..')
const STAGE = join(HERE, 'stage-office-engine.mjs')
const ENGINE_PREFIX = '@deepseek-ai/libreoffice-kit'

let failures = 0
const ok = (msg) => console.log(`  ok   ${msg}`)
const fail = (msg) => {
  failures++
  console.log(`  FAIL ${msg}`)
}
function assert(cond, msg) {
  if (cond) ok(msg)
  else fail(msg)
  return !!cond
}

function sha256(file) {
  return new Promise((res, rej) => {
    const h = createHash('sha256')
    createReadStream(file).on('data', (d) => h.update(d)).on('error', rej).on('end', () => res(h.digest('hex')))
  })
}

function runStage(args, opts = {}) {
  return spawnSync(process.execPath, [STAGE, ...args], { encoding: 'utf8', cwd: REPO, timeout: opts.timeout ?? 600_000, maxBuffer: 64 * 1024 * 1024 })
}

async function walk(root, rel = '', out = []) {
  for (const e of await readdir(join(root, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) await walk(root, r, out)
    else if (e.isFile()) out.push(r)
  }
  return out
}

/** A syntactically valid but entirely fake engine package. */
async function fakePackage(dir, { target = 'win32-x64', files, manifest }) {
  await mkdir(join(dir, 'licenses'), { recursive: true })
  await mkdir(join(dir, 'sources'), { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: `${ENGINE_PREFIX}-${target}`, version: '0.1.4' }, null, 2))
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(dirname(join(dir, rel)), { recursive: true })
    await writeFile(join(dir, rel), body)
  }
  const hashes = {}
  for (const rel of Object.keys(files)) hashes[rel] = await sha256(join(dir, rel))
  const m = {
    schemaVersion: 1,
    version: '0.1.4',
    platform: target,
    status: 'built',
    engine: { kind: target === 'wasm' ? 'wasm' : 'native' },
    files: manifest ? { ...hashes, ...manifest } : hashes,
  }
  await writeFile(join(dir, 'prebuilds.json'), JSON.stringify(m, null, 2))
  return m
}

function assertNothingPublished(outDir, target, label) {
  assert(!existsSync(join(outDir, target)), `${label}: no <out>/${target} was published`)
  const leftovers = existsSync(outDir) ? readdirSync(outDir).filter((n) => n.startsWith('.stage-')) : []
  assert(leftovers.length === 0, `${label}: no half-built .stage-* directory left behind (found ${leftovers.length})`)
  if (existsSync(join(outDir, target))) fail(`${label}: refusing to continue with a published directory`)
}

// ────────────────────────────── 1. fail-closed fixtures ──────────────────────────────
console.log('\n[1] fake payloads must fail closed and publish nothing')
{
  const roots = []
  try {
    // (a) a hash that does not match the payload
    {
      const tmp = await mkdtemp(join(tmpdir(), 'fatiao-office-stage-')); roots.push(tmp)
      const src = join(tmp, 'pkg'); const out = join(tmp, 'out')
      await fakePackage(src, {
        files: { 'a.txt': 'alpha', 'b.txt': 'beta' },
        manifest: { 'b.txt': 'deadbeef'.repeat(8) },
      })
      const r = runStage(['--platform', 'win32-x64', '--from', src, '--out', out])
      assert(r.status !== 0, `hash mismatch: non-zero exit (got ${r.status})`)
      assert(/sha256 mismatch/.test(r.stderr + r.stdout), 'hash mismatch: reports the sha256 mismatch')
      assertNothingPublished(out, 'win32-x64', 'hash mismatch')
    }
    // (b) a file named in prebuilds.json that is not in the package
    {
      const tmp = await mkdtemp(join(tmpdir(), 'fatiao-office-stage-')); roots.push(tmp)
      const src = join(tmp, 'pkg'); const out = join(tmp, 'out')
      await fakePackage(src, { files: { 'a.txt': 'alpha' }, manifest: { 'missing/ghost.bin': 'ab'.repeat(32) } })
      const r = runStage(['--platform', 'win32-x64', '--from', src, '--out', out])
      assert(r.status !== 0, `missing file: non-zero exit (got ${r.status})`)
      assert(/not in the source package/.test(r.stderr + r.stdout), 'missing file: reports the missing entry')
      assertNothingPublished(out, 'win32-x64', 'missing file')
    }
    // (c) a valid payload whose staged path blows the Windows budget
    {
      const tmp = await mkdtemp(join(tmpdir(), 'fatiao-office-stage-')); roots.push(tmp)
      const src = join(tmp, 'pkg'); const out = join(tmp, 'out')
      const deep = Array.from({ length: 5 }, (_, i) => `seg-${i}-${'x'.repeat(35)}`).join('/') + '/leaf.bin'
      const staged = `win32-x64/node_modules/${ENGINE_PREFIX}-win32-x64/${deep}`
      assert(staged.length > 240, `overlong fixture really is over budget (${staged.length} > 240)`)
      await fakePackage(src, { files: { [deep]: 'deep' } })
      const r = runStage(['--platform', 'win32-x64', '--from', src, '--out', out])
      assert(r.status !== 0, `overlong path: non-zero exit (got ${r.status})`)
      assert(/too long for Windows/.test(r.stderr + r.stdout), 'overlong path: reports the Windows path budget')
      assertNothingPublished(out, 'win32-x64', 'overlong path')
    }
  } finally {
    for (const d of roots) await rm(d, { recursive: true, force: true })
  }
}

// ────────────────────────────── 2. real win32-x64 staging ──────────────────────────────
console.log('\n[2] real win32-x64 engine package')
let realRoot
try {
  realRoot = await mkdtemp(join(tmpdir(), 'fatiao-office-real-'))
  const out = join(realRoot, 'office')
  const r = runStage(['--platform', 'win32-x64', '--out', out])
  if (r.status !== 0) {
    fail(`staging exited ${r.status}\n${r.stderr}${r.stdout}`)
  } else {
    const dest = join(out, 'win32-x64')
    const pkgDir = join(dest, 'node_modules', `${ENGINE_PREFIX}-win32-x64`)
    const receiptPath = join(dest, 'receipt.json')
    if (!assert(existsSync(receiptPath), 'receipt.json written')) throw new Error('no receipt')
    const receipt = JSON.parse(await readFile(receiptPath, 'utf8'))
    assert(receipt.platform === 'win32-x64' && receipt.engineTarget === 'win32-x64' && receipt.enginePackage === `${ENGINE_PREFIX}-win32-x64`, `receipt declares platform/package (${receipt.enginePackage}@${receipt.enginePackageVersion})`)
    assert(receipt.enginePackageVersion === '0.1.4' && receipt.kitVersion === '0.1.4', `receipt pins 0.1.4 (kit ${receipt.kitVersion})`)
    assert(typeof receipt.stagedAt === 'string' && !Number.isNaN(Date.parse(receipt.stagedAt)), `receipt records a staging time (${receipt.stagedAt})`)
    assert(typeof receipt.scriptVersion === 'string', `receipt records the script version (${receipt.scriptVersion})`)
    assert(typeof receipt.source.tarballSha256 === 'string' || typeof receipt.source.path === 'string', `receipt records the source (${receipt.source.kind}${receipt.source.tarballSha256 ? ` sha256 ${receipt.source.tarballSha256}` : ` ${receipt.source.path}`})`)
    assert(/NODE_PATH/.test(receipt.layout.nodePathEntry), 'receipt documents the NODE_PATH runtime contract')
    // NODE_PATH 条目被当成 node_modules 目录用（查找是 <entry>/<包名>）：写高一层就一条都解析不到。
    assert(
      receipt.layout.nodePathEntry.startsWith('office/win32-x64/node_modules'),
      'receipt NODE_PATH entry is the dir that directly contains the engine package',
    )
    // electron-builder 的 extraResources 必须落到 <resources>/office/<platform>/，否则
    // verify-bundled-payloads（按 office/<platform>/ 门禁）会红，且打包后运行时按同一路径找引擎会找不到。
    for (const yml of ['electron-builder.yml', 'electron-builder.arm64.yml']) {
      const text = readFileSync(join(REPO, 'apps', 'desktop', yml), 'utf8')
      const mapped = [...text.matchAll(/- from: resources\/office\/([a-z0-9-]+)\n\s+to: (\S+)/g)].map((m) => [m[1], m[2]])
      assert(mapped.length > 0, `${yml}: declares the engine extraResources entry`)
      for (const [from, to] of mapped) {
        assert(to === `office/${from}`, `${yml}: resources/office/${from} must land at office/${from} (got ${to})`)
      }
    }
    // 打包完整性（P1-C4）：引擎与 kit 本体只能在 resources/office/<platform>/ 里随包一份。
    // 平台引擎包是 kit 的 production deps，不排除的话 electron-builder 会把它们再塞进 app.asar
    // （多一份 ~182 MB，而且 asar 里的原生二进制根本执行不了）。kit 本体同样排除：它随 staged 树
    // 走，宿主与启动器都按绝对路径从那里加载；留在 asar 里就会变成「两份、在不同环境下解析不同」
    // 的副本 —— 这正是本次修复的故障类别。
    for (const yml of ['electron-builder.yml', 'electron-builder.arm64.yml']) {
      const text = readFileSync(join(REPO, 'apps', 'desktop', yml), 'utf8')
      assert(
        text.includes("- '!node_modules/@deepseek-ai/libreoffice-kit-*/**'"),
        `${yml}: excludes the engine platform packages from the app bundle`,
      )
      // 启动器必须进包：技能与 officeCli.ts 都按 <resources>/office/bin 找 dsoffice。
      assert(
        /- from: resources\/office\/bin\n\s+to: office\/bin/.test(text),
        `${yml}: ships the engine launchers to office/bin`,
      )
      assert(
        text.includes("- '!node_modules/@deepseek-ai/libreoffice-kit/**'"),
        `${yml}: excludes the kit body from app.asar (exactly one copy, in the staged tree)`,
      )
      const unpack = text.slice(text.indexOf('asarUnpack:'), text.indexOf('win:'))
      assert(
        !/node_modules\/@deepseek-ai\/libreoffice-kit/.test(unpack),
        `${yml}: does NOT asar-unpack the kit body any more (it ships in resources/office/<platform>/)`,
      )
    }

    // MPL-2.0 obligations: licences + corresponding sources + manifest ride along.
    const licenses = existsSync(join(pkgDir, 'licenses')) ? readdirSync(join(pkgDir, 'licenses')).sort() : []
    assert(licenses.length >= 3 && licenses.includes('LibreOffice-MPL-2.0.txt') && licenses.includes('DeepSeek-Harness-MIT.txt'), `licenses/ retained (${licenses.join(', ') || 'empty'})`)
    assert(existsSync(join(pkgDir, 'sources')) && statSync(join(pkgDir, 'sources')).isDirectory(), 'sources/ (corresponding source) retained')
    assert(existsSync(join(pkgDir, 'prebuilds.json')), 'prebuilds.json retained')
    assert(existsSync(join(pkgDir, 'bin', 'libreoffice-kit.exe')), 'native engine binary present')

    // Independent re-verification: hash the staged tree against the manifest
    // that shipped with it, not against anything the stager kept in memory.
    const manifest = JSON.parse(await readFile(join(pkgDir, 'prebuilds.json'), 'utf8'))
    const listed = Object.keys(manifest.files)
    let bad = 0
    for (const rel of listed) {
      const p = join(pkgDir, rel)
      if (!existsSync(p)) { bad++; continue }
      if ((await sha256(p)) !== manifest.files[rel]) bad++
    }
    assert(bad === 0, `every one of ${listed.length} manifest hashes re-verified off disk`)
    assert(receipt.hashedFileCount === listed.length, `receipt hashes ${receipt.hashedFileCount} files, manifest lists ${listed.length}`)
    const actual = await walk(pkgDir)
    assert(receipt.fileCount === actual.length, `receipt fileCount ${receipt.fileCount} == ${actual.length} files on disk`)

    const bytes = actual.reduce((n, f) => n + statSync(join(pkgDir, f)).size, 0)
    let longest = ''
    for (const f of actual) {
      const rel = `win32-x64/node_modules/${ENGINE_PREFIX}-win32-x64/${f}`
      if (rel.length > longest.length) longest = rel
    }
    console.log(`       size ${(bytes / 1048576).toFixed(1)} MiB, ${actual.length} files, longest staged path ${longest.length} chars`)
    console.log(`       ${longest}`)
    assert(longest.length <= 240, `longest staged path stays inside the 240-char budget`)
  }
} finally {
  if (realRoot) await rm(realRoot, { recursive: true, force: true })
}

// ────────────────────────────── 3. real linux-x64 staging + real conversion ──────────────────────────────
console.log('\n[3] real linux-x64 (wasm payload) engine: resolve from the staged tree, then render a docx')
let wasmRoot
try {
  wasmRoot = await mkdtemp(join(tmpdir(), 'fatiao-office-wasm-'))
  const out = join(wasmRoot, 'office')
  // `linux-x64` must land in office/linux-x64/ while carrying the `wasm` payload —
  // the directory name is the platform id, the npm package is the engine.
  const r = runStage(['--platform', 'linux-x64', '--out', out])
  if (r.status !== 0) {
    fail(`linux-x64 staging exited ${r.status}\n${r.stderr}${r.stdout}`)
  } else {
    const engine = `${ENGINE_PREFIX}-wasm`
    assert(existsSync(join(out, 'linux-x64', 'receipt.json')), 'staged under office/linux-x64/, not office/wasm/')
    const lr = JSON.parse(await readFile(join(out, 'linux-x64', 'receipt.json'), 'utf8'))
    assert(lr.platform === 'linux-x64' && lr.engineTarget === 'wasm' && lr.enginePackage === engine, `linux-x64 receipt maps to the wasm engine (${lr.engineTarget} -> ${lr.enginePackage}@${lr.enginePackageVersion})`)
    // P1-C4: the staged tree must resolve ALL of the kit's runtime imports by itself. No symlinks
    // into the repo's node_modules, no NODE_PATH, cwd inside the temp fixture — i.e. exactly the
    // environment of an install placed outside the repo. The previous version of this block linked
    // the repo's ~600 packages into the fixture, so it passed while the packaged artifact was
    // broken (`ERR_MODULE_NOT_FOUND: Cannot find package 'fflate'` out-of-repo). A check that
    // borrows the monorepo cannot see the bug it is supposed to catch.
    const nm = join(out, 'linux-x64', 'node_modules')
    const kitDir = join(nm, '@deepseek-ai', 'libreoffice-kit')
    if (!assert(existsSync(join(kitDir, 'lib', 'cli.js')), 'the staged tree carries the kit CLI (node_modules/@deepseek-ai/libreoffice-kit/lib/cli.js)')) {
      throw new Error('the staged tree has no kit CLI to run')
    }
    assert(existsSync(join(kitDir, 'lib', 'index.js')), 'the staged tree carries the kit module the host loads')
    assert(lr.kitEntry === 'node_modules/@deepseek-ai/libreoffice-kit/lib/cli.js', `receipt points at the staged kit CLI (${lr.kitEntry})`)
    const closurePkgs = Object.keys(lr.runtimeClosure?.packages ?? {})
    assert(closurePkgs.length > 0, `receipt records the staged runtime closure (${closurePkgs.length} packages, ${lr.runtimeClosure?.fileCount ?? 0} files)`)
    assert(!closurePkgs.includes('koffi'), 'linux-x64 does not stage koffi (it is required() only on win32)')
    const licenseTexts = existsSync(join(out, 'linux-x64', 'licenses')) ? readdirSync(join(out, 'linux-x64', 'licenses')) : []
    assert(licenseTexts.length >= closurePkgs.length - 1, `licence texts ride along for the closure (${licenseTexts.length} texts for ${closurePkgs.length} packages)`)

    // Every closure package must resolve INSIDE the staged tree, from the kit's own anchor — the
    // same resolution the staged CLI performs. Anything landing outside is a link back to the
    // monorepo, i.e. the false green this change removes.
    const kitRequire = createRequire(join(kitDir, 'lib', 'index.js'))
    const outside = []
    for (const pkgName of closurePkgs) {
      try {
        const resolved = kitRequire.resolve(pkgName)
        if (!resolved.startsWith(nm)) outside.push(`${pkgName} → ${resolved}`)
      } catch {
        outside.push(`${pkgName} → unresolvable`)
      }
    }
    assert(outside.length === 0, `all ${closurePkgs.length} closure package(s) resolve inside the staged tree${outside.length ? ` (outside: ${outside.slice(0, 3).join('; ')})` : ''}`)

    const inputPath = join(wasmRoot, 'in.docx')
    const outputPath = join(wasmRoot, 'out.pdf')
    const zip = new JSZip()
    zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
    zip.folder('_rels').file('.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
    zip.folder('word').file('document.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello Fatiao staged wasm engine</w:t></w:r></w:p></w:body></w:document>')
    await writeFile(inputPath, await zip.generateAsync({ type: 'nodebuffer' }))

    // Run the staged CLI with plain `node`, an EMPTY NODE_PATH and cwd in the temp fixture: ESM
    // resolution has nothing but the staged tree to work with, so a conversion proves the closure
    // is complete.
    const env = { ...process.env }
    delete env.NODE_PATH
    const e = spawnSync(process.execPath, [join(kitDir, 'lib', 'cli.js'), 'convert', '--input', inputPath, '--output', outputPath], {
      encoding: 'utf8',
      cwd: wasmRoot,
      timeout: 600_000,
      env,
    })
    if (e.status !== 0) {
      fail(`staged CLI conversion exited ${e.status}: ${(e.stderr || '').split('\n').slice(0, 6).join(' | ') || e.stdout}`)
    } else {
      const pdf = await readFile(outputPath)
      assert(pdf.length > 0 && pdf.subarray(0, 5).toString('latin1') === '%PDF-', `the staged CLI rendered a real PDF with no repo in reach (${pdf.length} bytes)`)
      assert(/"backend":"wasm"/.test(e.stdout ?? ''), `the staged CLI reported the wasm backend (${(e.stdout ?? '').trim().split('\n').pop()})`)
    }
    const wr = JSON.parse(await readFile(join(out, 'linux-x64', 'receipt.json'), 'utf8'))
    console.log(`       linux-x64 receipt: ${wr.enginePackage}@${wr.enginePackageVersion}, ${(wr.totalBytes / 1048576).toFixed(1)} MiB, longest path ${wr.longestRelativePath.length}`)
    console.log(`       runtime closure: ${closurePkgs.length} packages, ${wr.runtimeClosure.fileCount} files, ${(wr.runtimeClosure.bytes / 1048576).toFixed(1)} MiB, skipped ${JSON.stringify(wr.runtimeClosure.skipped)}`)
  }
} finally {
  if (wasmRoot) await rm(wasmRoot, { recursive: true, force: true })
}

console.log(`\nofficeEngineStage.selfcheck: ${failures ? `${failures} FAILED` : 'all checks passed'}`)
process.exit(failures ? 1 : 0)
