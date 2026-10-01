/**
 * Run: node apps/desktop/src/main/artifact/exportAtomicity.selfcheck.mjs
 * Node only, temp dataRoot, no electron.
 *
 * P0-B 输出原子性：用户可见落盘（导出/另存/媒体 sidecar/索引）此前是裸 writeFileSync /
 * copyFileSync —— 崩溃或写满会留下半截文件，且默认权限受 umask 影响。这里断言：
 *   (a) 写入内容正确、POSIX 0600；
 *   (b) 写到一半失败不留半成品、不留 tmp、旧目标原样；
 *   (c) 目标已存在时的覆盖语义（不留 tmp，只留目标）；
 *   (d) pptxMedia 只有 size>0 才算已存在（0 字节半成品会被重写）；
 *   (e) store.saveIndex 原子；ipc.ts 四处落盘都走原子写且取消语义仍在写之前。
 */
import { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync, statSync, mkdirSync, existsSync } from 'fs'
import { join, dirname } from 'path'
import { tmpdir } from 'os'
import { fileURLToPath } from 'url'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const { createJiti } = require('jiti')
const jiti = createJiti(here)

let n = 0
function assert(cond, label) {
  if (!cond) {
    console.error('FAIL:', label)
    process.exit(1)
  }
  n++
  console.log('PASS:', label)
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-atomic-'))
const { writeFileAtomicSync, copyFileAtomicSync } = await jiti.import(join(here, 'writeAtomic.ts'))

const tmpFiles = (dir) => {
  try {
    return readdirSync(dir).filter((f) => f.endsWith('.tmp'))
  } catch {
    return []
  }
}

try {
  const dir = join(root, 'out')
  mkdirSync(dir, { recursive: true })
  const target = join(dir, 'artifact.pdf')

  // ── (a) 内容正确 + 0600 ──
  writeFileAtomicSync(target, 'hello 发条')
  assert(readFileSync(target, 'utf8') === 'hello 发条', 'a string content written correctly')
  const buf = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d])
  writeFileAtomicSync(target, buf)
  assert(readFileSync(target).equals(buf), 'a buffer content written correctly')
  assert(tmpFiles(dir).length === 0, 'a no tmp file left after a successful write')
  if (process.platform !== 'win32') {
    const mode = statSync(target).mode & 0o777
    assert(mode === 0o600, `a POSIX mode is 0600 (got 0${mode.toString(8)})`)
  } else {
    console.log('SKIP: POSIX 0600 check on Windows')
  }

  // ── (b) 写到一半失败：不留半成品/tmp，旧目标原样 ──
  writeFileAtomicSync(target, 'OLD')
  let threw = false
  try {
    writeFileAtomicSync(target, 12345) // invalid data → writeSync throws mid-write
  } catch {
    threw = true
  }
  assert(threw, 'b invalid data makes the atomic write throw')
  assert(readFileSync(target, 'utf8') === 'OLD', 'b failed write leaves the previous target intact')
  assert(tmpFiles(dir).length === 0, 'b failed write cleans up its tmp')

  // 目标目录不存在 → 失败，且不创建任何东西
  const missingDir = join(root, 'missing')
  let threw2 = false
  try {
    writeFileAtomicSync(join(missingDir, 'x.bin'), 'x')
  } catch {
    threw2 = true
  }
  assert(threw2 && !existsSync(missingDir), 'b missing parent dir: throws, nothing created')

  // ── (c) 覆盖已有目标 ──
  writeFileAtomicSync(target, 'NEW')
  assert(readFileSync(target, 'utf8') === 'NEW', 'c overwrite replaces an existing target')
  assert(readdirSync(dir).length === 1 && tmpFiles(dir).length === 0, 'c overwrite leaves exactly the target, no tmp')

  // ── (c2) copyFileAtomicSync ──
  const src = join(dir, 'src.bin')
  writeFileSync(src, 'COPYSRC')
  const dst = join(dir, 'dst.bin')
  writeFileSync(dst, 'PRE-EXISTING')
  copyFileAtomicSync(src, dst)
  assert(readFileSync(dst, 'utf8') === 'COPYSRC', 'c copy overwrites an existing dest atomically')
  assert(tmpFiles(dir).length === 0, 'c copy leaves no tmp')
  if (process.platform !== 'win32') {
    const mode = statSync(dst).mode & 0o777
    assert(mode === 0o600, `c copied dest is 0600, not the source's umask-derived mode (got 0${mode.toString(8)})`)
  }
  let threw3 = false
  try {
    copyFileAtomicSync(join(dir, 'nope.bin'), join(dir, 'dst2.bin'))
  } catch {
    threw3 = true
  }
  assert(threw3 && !existsSync(join(dir, 'dst2.bin')) && tmpFiles(dir).length === 0, 'c missing source: throws, no partial dest, no tmp')

  // ── (d) pptxMedia: 只有 size>0 才算已存在 ──
  const { setArtifactDataRoot } = await jiti.import(join(here, 'store.ts'))
  const { writeMediaFiles, mediaDirFor } = await jiti.import(join(here, 'pptxMedia.ts'))
  process.env.FATIAO_DATA_ROOT = root
  setArtifactDataRoot(root)

  const artifactId = 'art_atomic_1'
  const ref = `${'a'.repeat(40)}.png`
  const mediaDir = mediaDirFor(artifactId)
  mkdirSync(mediaDir, { recursive: true })
  writeFileSync(join(mediaDir, ref), Buffer.alloc(0)) // crash leftover: zero-byte sidecar
  const entries = [{ ref, ext: 'png', bytes: Buffer.from([1, 2, 3, 4]) }]
  const w1 = await writeMediaFiles(artifactId, entries)
  assert(w1 === 1, `d zero-byte sidecar is rewritten (written=${w1})`)
  assert(statSync(join(mediaDir, ref)).size === 4, 'd rewritten sidecar has the real bytes')
  const w2 = await writeMediaFiles(artifactId, entries)
  assert(w2 === 0, `d a non-empty sidecar is skipped (written=${w2})`)
  assert(readFileSync(join(mediaDir, ref)).equals(Buffer.from([1, 2, 3, 4])), 'd skip does not clobber existing bytes')
  assert(tmpFiles(mediaDir).length === 0, 'd media write leaves no tmp')

  // ── (e) store.saveIndex 原子 + ipc.ts 四处落盘走原子写 ──
  const { saveArtifact } = await jiti.import(join(here, 'store.ts'))
  await saveArtifact({
    id: 'art_idx_1',
    sessionId: 'sess_atomic',
    format: 'document',
    title: 't',
    status: 'draft',
    createdAt: 1,
    updatedAt: 2,
    content: { format: 'document', markdown: 'hi' },
  })
  const artifactsDir = join(root, 'artifacts')
  const idx = JSON.parse(readFileSync(join(artifactsDir, 'index.json'), 'utf8')) // throws if truncated
  assert(Array.isArray(idx.items) && idx.items.some((i) => i.id === 'art_idx_1'), 'e index.json parses and holds the saved item')
  assert(tmpFiles(artifactsDir).length === 0, 'e index write leaves no tmp')

  const ipcSrc = readFileSync(join(here, 'ipc.ts'), 'utf8')
  assert(!/writeFileSync\(/.test(ipcSrc) && !/copyFileSync\(/.test(ipcSrc), 'e ipc.ts has no raw writeFileSync/copyFileSync left')
  assert(
    (ipcSrc.match(/(?:writeFileAtomicSync|copyFileAtomicSync)\(/g) ?? []).length === 4,
    'e ipc.ts routes all 4 user-visible sinks through atomic writes',
  )
  for (const m of ipcSrc.matchAll(/(?:writeFileAtomicSync|copyFileAtomicSync)\(/g)) {
    const before = ipcSrc.slice(0, m.index)
    const dlg = before.lastIndexOf('showSaveDialog(')
    const guard = before.lastIndexOf('canceled')
    assert(dlg >= 0 && guard > dlg, `e atomic write @${m.index} still sits after its cancel guard`)
  }
  const storeSrc = readFileSync(join(here, 'store.ts'), 'utf8')
  assert(/writeFileAtomicSync\(indexPath\(\)/.test(storeSrc), 'e store.saveIndex is atomic')
  const mediaSrc = readFileSync(join(here, 'pptxMedia.ts'), 'utf8')
  assert(/existsNonEmpty\(fp\)/.test(mediaSrc), 'e pptxMedia uses the size>0 existence check')
  assert(!/existsSync\(fp\)\) continue/.test(mediaSrc), 'e pptxMedia no longer short-circuits on bare existsSync')

  console.log(`\n${n} assertions passed`)
} finally {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    /* fixture cleanup is best-effort */
  }
}
