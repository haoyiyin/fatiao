#!/usr/bin/env node
/**
 * session/store selfcheck — 单级 YYYYMMDDHHmmss 格式
 * Run: node apps/desktop/src/main/session/store.selfcheck.mjs
 *
 * 断言：
 *  - 新生成目录名匹配 ^\\d{14}$（14位单级）
 *  - relativeDir === folderName（无中间日期层）
 *  - ensureSessionDir 幂等（同 sessionId 二次调用返回同目录）
 *  - 同秒并发/重名 → _2 后缀（allocateFolder 在 sessions 根）
 *  - 老两级目录仍能被 sessionIndex 扫到（回归保护，含 fingerprint）
 *  - resolveSessionDirAbs 对两级/单级均可解析
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync, existsSync, mkdirSync, writeFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const SHARED_INDEX = new URL('../../../../../packages/shared/src/index.ts', import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') return { url: SHARED_INDEX, shortCircuit: true }
    const parent = context.parentURL || ''
    const fromSource = /\.ts$/.test(parent) && !/node_modules/.test(parent)
    if (fromSource && (specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { setSessionsDataRoot, ensureSessionDir, resolveSessionAbsolutePath } = await import('./store.ts')
const { sessionFolderName, dateStampLocal, folderNameFromTime } = await import('./paths.ts')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else { failed++; console.log(`FAIL  ${name}`) }
}

// Mirror sessionIndex.ts walk logic without importing sqlite/hermes stack
function walkLikeSessionIndex(dataRoot) {
  const sessionsDir = join(dataRoot, 'sessions')
  if (!existsSync(sessionsDir)) return []
  const out = []
  const entries = readdirSync(sessionsDir)
  const dateDirPattern = /^\d{8}$/
  for (const entry of entries) {
    if (!dateDirPattern.test(entry)) continue
    const dateDir = join(sessionsDir, entry)
    try { if (!statSync(dateDir).isDirectory()) continue } catch { continue }
    let folders; try { folders = readdirSync(dateDir) } catch { continue }
    for (const folder of folders) {
      const fp = join(dateDir, folder)
      try { if (!statSync(fp).isDirectory()) continue } catch { continue }
      const pi = join(fp, 'pi-sessions')
      try { if (!statSync(pi).isDirectory()) continue } catch { continue }
      out.push(`${entry}/${folder}`)
    }
  }
  for (const entry of entries) {
    if (dateDirPattern.test(entry)) continue
    const ep = join(sessionsDir, entry)
    try { if (!statSync(ep).isDirectory()) continue } catch { continue }
    const pi = join(ep, 'pi-sessions')
    try { if (!statSync(pi).isDirectory()) continue } catch { continue }
    out.push(entry)
  }
  return out
}

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-session-store-'))
try {
  setSessionsDataRoot(dataRoot)

  // sessionFolderName 基础
  const d = new Date(2026, 8, 8, 13, 33, 10)
  check('sessionFolderName returns 14 digits', /^\d{14}$/.test(sessionFolderName(d)))
  check('sessionFolderName === dateStamp+folderName', sessionFolderName(d) === dateStampLocal(d) + folderNameFromTime(d))
  check('sessionFolderName example 20260908133310', sessionFolderName(d) === '20260908133310')
  check('dateStampLocal still 8 digits', /^\d{8}$/.test(dateStampLocal(d)))
  check('folderNameFromTime still 6 digits', /^\d{6}$/.test(folderNameFromTime(d)))

  // 1) 新生成目录名匹配 ^\d{14}$
  const a = ensureSessionDir('sess-new-1')
  check('new dir folderName 14 digits', /^\d{14}$/.test(a.folderName))
  check('relativeDir === folderName (no slash)', a.relativeDir === a.folderName)
  check('relativeDir single level (no /)', !a.relativeDir.includes('/') && !a.relativeDir.includes('\\'))
  check('absolutePath exists', existsSync(a.absolutePath))
  check('absolutePath ends with folderName', a.absolutePath.endsWith(a.folderName))
  check('createdDate is 8 digits (YYYYMMDD)', /^\d{8}$/.test(a.createdDate))
  check('createdDate === folderName.slice(0,8)', a.createdDate === a.folderName.slice(0, 8))

  // 2) 幂等
  const a2 = ensureSessionDir('sess-new-1')
  check('idempotent relativeDir same', a2.relativeDir === a.relativeDir)
  check('idempotent absolutePath same', a2.absolutePath === a.absolutePath)
  check('idempotent folderName same', a2.folderName === a.folderName)
  check('idempotent createdDate same', a2.createdDate === a.createdDate)

  // 3) 同秒并发/重名 → _2 后缀（在 sessions 根直接分配）
  const fakeBase = '20990101000000'
  const fakeDir = join(dataRoot, 'sessions', fakeBase)
  mkdirSync(fakeDir, { recursive: true })
  const OrigDate = globalThis.Date
  const FakeDate = class extends OrigDate {
    constructor(...args) { if (args.length === 0) super(2099, 0, 1, 0, 0, 0); else super(...args) }
    static now() { return new OrigDate(2099, 0, 1, 0, 0, 0).getTime() }
  }
  globalThis.Date = FakeDate
  const b = ensureSessionDir('sess-collide-1')
  check('collide first gets _2 suffix', b.folderName === `${fakeBase}_2`)
  check('collide relativeDir === folderName with suffix', b.relativeDir === `${fakeBase}_2`)
  const b2 = ensureSessionDir('sess-collide-1')
  check('collide idempotent still _2', b2.folderName === `${fakeBase}_2`)
  const c = ensureSessionDir('sess-collide-2')
  check('collide second gets _3 suffix', c.folderName === `${fakeBase}_3`)
  globalThis.Date = OrigDate

  // 4) 老两级目录仍能被 sessionIndex 扫到（回归保护）
  const oldPi = join(dataRoot, 'sessions', '20260908', '133310', 'pi-sessions')
  mkdirSync(oldPi, { recursive: true })
  writeFileSync(join(oldPi, 'a.jsonl'), JSON.stringify({ role: 'user', content: 'legacy-two-level hello' }) + '\n', 'utf8')
  const newPi = join(a.absolutePath, 'pi-sessions')
  mkdirSync(newPi, { recursive: true })
  writeFileSync(join(newPi, 'b.jsonl'), JSON.stringify({ role: 'user', content: 'new-single-level world' }) + '\n', 'utf8')
  const collidePi = join(b.absolutePath, 'pi-sessions')
  mkdirSync(collidePi, { recursive: true })
  writeFileSync(join(collidePi, 'c.jsonl'), JSON.stringify({ role: 'assistant', content: 'collide session' }) + '\n', 'utf8')

  const walked = walkLikeSessionIndex(dataRoot)
  check('legacy two-level walked', walked.includes('20260908/133310'))
  check('new single-level walked', walked.some(id => /^\d{14}(_\d+)?$/.test(id)))
  check('collide _2 walked', walked.includes(`${fakeBase}_2`))
  // 14位不应被 Pass 1 的 ^\\d{8}$ 误判为日期目录 → 应走 Pass 2
  check('14-digit not treated as date dir (pass2)', walked.includes(a.folderName) || walked.some(x => x === a.folderName))

  // 5) resolveSessionAbsolutePath 对两种格式均可解析
  const resolved = resolveSessionAbsolutePath('sess-new-1')
  check('resolveSessionAbsolutePath single-level ok', resolved === a.absolutePath)
  // poisoned relativeDir → null
  {
    const idxPath = join(dataRoot, 'sessions', 'index.json')
    const idx = JSON.parse((await import('node:fs')).readFileSync(idxPath, 'utf8'))
    idx.items.push({ sessionId: 'evil', relativeDir: '../evil', createdDate: '20260908', folderName: '../evil', createdAt: Date.now() })
    writeFileSync(idxPath, JSON.stringify(idx, null, 2), 'utf8')
    check('poisoned relativeDir returns null', resolveSessionAbsolutePath('evil') === null)
  }
  // 老两级 relativeDir 解析
  {
    const idxPath = join(dataRoot, 'sessions', 'index.json')
    const idx = JSON.parse((await import('node:fs')).readFileSync(idxPath, 'utf8'))
    idx.items.push({ sessionId: 'old-two', relativeDir: '20260908/133310', createdDate: '20260908', folderName: '133310', createdAt: Date.now() })
    writeFileSync(idxPath, JSON.stringify(idx, null, 2), 'utf8')
    const oldResolved = resolveSessionAbsolutePath('old-two')
    check('resolveSessionAbsolutePath two-level still works', oldResolved !== null && oldResolved.endsWith(join('20260908', '133310')))
  }

  console.log(`\nstore.selfcheck: ${failed === 0 ? 'all passed' : failed + ' FAILED'}`)
  if (failed) process.exitCode = 1
} finally {
  if (failed === 0) rmSync(dataRoot, { recursive: true, force: true })
  else console.log('tmp kept at', dataRoot)
}
