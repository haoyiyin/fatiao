#!/usr/bin/env node
/**
 * artifacts selfcheck — 「产物」栏的数据源（lane D，spec §4 Lane D-4）。
 *
 * run: node --import tsx apps/desktop/src/main/activity/artifacts.selfcheck.mjs
 * （纯 node；本模块不 import electron，dataRoot 全用 os.tmpdir() 下的临时目录）
 *
 * 覆盖（spec §4 Lane D-4 + Lane D-10）：
 *   ① 行形状逐字段：{ id, artifactId, sessionId, title, format, status, ts, exists }
 *      （标题原样取 meta.title；不出现任何文件路径字段）。
 *   ② exists = true 只在「产物文件/meta 还加载得出来」**且**「会话没删」时。
 *   ③ 文件被删掉 ⇒ exists=false；会话被墓碑 ⇒ 也 false（即使文件还在）。
 *   ④ 会话索引条目不见了 ⇒ exists=false（点进去只会空会话）。
 *   ⑤ 排序最新在前（逐条）+ limit 生效 / 截的是最新的。
 *   ⑥ 空 dataRoot / 目录不存在 / 坏 index.json ⇒ [] 且不抛。
 *   ⑦ 脏 meta 行（缺 id/sessionId/updatedAt、NaN 时间）跳过；损坏的产物文件
 *      （quarantine 掉）⇒ 那一条 exists=false，其它条不受影响。
 *   ⑧ 纯函数 `normalizeArtifactMeta`：非对象 / 数组 / 字符串行**逐条**跳过而不是
 *      整批丢掉，排序与裁剪和 ⑤ 同口径。（真 `listArtifactMeta()` 遇到 null 会在它
 *      自己的 sort 上抛，脏行到不了本模块 —— 所以过滤逻辑单独在这一层钉住。）
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'

const SHARED_INDEX = new URL('../../../../../packages/shared/src/index.ts', import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') return { url: SHARED_INDEX, shortCircuit: true }
    const parent = context.parentURL || ''
    const fromSource = /\.ts$/.test(parent) && !/node_modules/.test(parent)
    if (
      fromSource &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { buildArtifactRows, normalizeArtifactMeta, ARTIFACTS_DEFAULT_LIMIT } = await import('./artifacts.ts')
const { setSessionsDataRoot } = await import('../session/store.ts')
const { setArtifactDataRoot } = await import('../artifact/store.ts')

let passed = 0
let failed = 0
const check = (name, cond, detail) => {
  if (cond) {
    passed++
    console.log(`  ok    ${name}`)
  } else {
    failed++
    console.log(`  FAIL  ${name}${detail === undefined ? '' : ` — ${String(detail).slice(0, 400)}`}`)
  }
}

const roots = []
const newRoot = (tag) => {
  const root = mkdtempSync(join(tmpdir(), `fatiao-artifacts-${tag}-`))
  roots.push(root)
  return root
}

function writeSessionIndex(root, items, deleted = []) {
  const dir = join(root, 'sessions')
  mkdirSync(dir, { recursive: true })
  for (const it of items) mkdirSync(join(dir, ...String(it.relativeDir).split('/')), { recursive: true })
  writeFileSync(join(dir, 'index.json'), JSON.stringify({ version: 1, items, deleted }, null, 2), 'utf8')
}

function writeArtifactIndex(root, items) {
  const dir = join(root, 'artifacts')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'index.json'), JSON.stringify({ version: 1, items }, null, 2), 'utf8')
}

const meta = (id, sessionId, updatedAt, extra = {}) => ({
  id,
  sessionId,
  format: 'document',
  title: `产物 ${id}`,
  status: 'final',
  updatedAt,
  sizeHint: 10,
  ...extra,
})

/** 真产物文档（ArtifactDocument.parse 要 createdAt/updatedAt/content）。 */
function writeDoc(root, id, sessionId, extra = {}) {
  const dir = join(root, 'artifacts')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, `${id}.json`),
    JSON.stringify({
      id,
      sessionId,
      format: 'document',
      title: `产物 ${id}`,
      status: 'final',
      createdAt: 1,
      updatedAt: 2,
      content: { format: 'document', markdown: '# hi' },
      ...extra,
    }),
    'utf8',
  )
}

const T0 = 1_700_000_000_000

try {
  // ── ① 行形状 + ② exists 两个条件 ──────────────────────────────────────────
  {
    const root = newRoot('shape')
    writeSessionIndex(root, [
      { sessionId: 's-live', relativeDir: 'live', createdDate: '2026', folderName: 'live', createdAt: T0, title: '活的会话' },
      { sessionId: 's-dead', relativeDir: 'dead', createdDate: '2026', folderName: 'dead', createdAt: T0, title: '删掉的会话' },
    ], ['s-dead'])
    writeArtifactIndex(root, [meta('a1', 's-live', T0 + 1000), meta('a2', 's-dead', T0 + 2000)])
    writeDoc(root, 'a1', 's-live')
    writeDoc(root, 'a2', 's-dead')
    setSessionsDataRoot(root)
    setArtifactDataRoot(root)

    const rows = await buildArtifactRows(root, 100)
    check('① 两条产物各一行', rows.length === 2, JSON.stringify(rows))
    const r = rows.find((x) => x.artifactId === 'a1') ?? {}
    check(
      '① 字段齐全且类型正确（id/artifactId/sessionId/title/format/status/ts/exists）',
      typeof r.id === 'string' &&
        r.id === 'artifact:a1' &&
        r.artifactId === 'a1' &&
        r.sessionId === 's-live' &&
        r.title === '产物 a1' &&
        r.format === 'document' &&
        r.status === 'final' &&
        r.ts === T0 + 1000 &&
        r.exists === true,
      JSON.stringify(r),
    )
    check(
      '① 行里没有文件路径字段（internal 用途，不外泄路径）',
      ['path', 'filePath', 'sourcePath', 'abs', 'url'].every((k) => !(k in r)),
      JSON.stringify(Object.keys(r)),
    )
    check('② 文件 + 会话都在 ⇒ exists=true', r.exists === true, JSON.stringify(r))
    check(
      '③ 会话被墓碑 ⇒ exists=false（哪怕产物文件还在）',
      rows.find((x) => x.artifactId === 'a2')?.exists === false,
      JSON.stringify(rows.find((x) => x.artifactId === 'a2')),
    )
    check('② 产物行不带会话标题（产物栏自己说「这是什么」）', !('sessionTitle' in r), JSON.stringify(Object.keys(r)))
  }

  // ── ③ 文件被删 / 索引条目消失 / ④ 会话条目消失 ────────────────────────────
  {
    const root = newRoot('missing')
    writeSessionIndex(root, [
      { sessionId: 's1', relativeDir: 'd1', createdDate: '2026', folderName: 'd1', createdAt: T0, title: '会话一' },
    ])
    writeArtifactIndex(root, [meta('live', 's1', T0 + 10), meta('gone', 's1', T0 + 20), meta('orphan', 'nope', T0 + 30)])
    writeDoc(root, 'live', 's1')
    writeDoc(root, 'orphan', 'nope') // 文件在，但会话索引里没有这个会话
    // 'gone' 故意不写文档文件 ⇒ loadArtifact ⇒ null
    setSessionsDataRoot(root)
    setArtifactDataRoot(root)

    const rows = await buildArtifactRows(root, 100)
    const byId = new Map(rows.map((r) => [r.artifactId, r]))
    check('③ 产物文档被删掉 ⇒ exists=false', byId.get('gone')?.exists === false, JSON.stringify(byId.get('gone')))
    check('④ 产物还在但会话索引条目没了 ⇒ exists=false', byId.get('orphan')?.exists === false, JSON.stringify(byId.get('orphan')))
    check('② 对照：两个都在的那条 exists=true', byId.get('live')?.exists === true, JSON.stringify(byId.get('live')))

    // 损坏的产物文件：store 会 quarantine 成 null ⇒ exists=false，其它行不受影响
    writeDoc(root, 'corrupt', 's1')
    writeFileSync(join(root, 'artifacts', 'corrupt.json'), '{not json', 'utf8')
    const idx = JSON.parse(readFileSync(join(root, 'artifacts', 'index.json'), 'utf8'))
    idx.items.push(meta('corrupt', 's1', T0 + 40))
    writeFileSync(join(root, 'artifacts', 'index.json'), JSON.stringify(idx), 'utf8')
    setArtifactDataRoot(root)
    const rows2 = await buildArtifactRows(root, 100)
    const byId2 = new Map(rows2.map((r) => [r.artifactId, r]))
    check('⑦ 损坏的产物文件 ⇒ 那一条 exists=false', byId2.get('corrupt')?.exists === false, JSON.stringify(byId2.get('corrupt')))
    check('⑦ 一条坏掉不影响其它条（live 仍然 true）', byId2.get('live')?.exists === true, JSON.stringify(byId2.get('live')))
  }

  // ── ⑤ 排序 + limit ───────────────────────────────────────────────────────
  {
    const root = newRoot('order')
    writeSessionIndex(root, [{ sessionId: 's1', relativeDir: 'd1', createdDate: '2026', folderName: 'd1', createdAt: T0, title: '会话' }])
    const items = []
    for (let i = 1; i <= 5; i++) {
      items.push(meta(`o${i}`, 's1', T0 + i * 100))
      writeDoc(root, `o${i}`, 's1')
    }
    writeArtifactIndex(root, items)
    setSessionsDataRoot(root)
    setArtifactDataRoot(root)

    const rows = await buildArtifactRows(root, 100)
    check('⑤ 最新在前（逐条：o5 → o1）', rows.map((r) => r.artifactId).join(',') === 'o5,o4,o3,o2,o1', JSON.stringify(rows.map((r) => r.artifactId)))
    const two = await buildArtifactRows(root, 2)
    check('⑤ limit=2 只返回两条，且是最新的两条', two.length === 2 && two.map((r) => r.artifactId).join(',') === 'o5,o4', JSON.stringify(two.map((r) => r.artifactId)))
    for (const bad of [0, -1, Number.NaN, undefined]) {
      let threw = null
      let out
      try {
        out = await buildArtifactRows(root, bad)
      } catch (err) {
        threw = err
      }
      check(`⑤ limit=${String(bad)} 退回默认（不抛、全给）`, threw === null && out.length === 5, threw ? String(threw) : JSON.stringify(out?.length))
    }
    check('⑤ ARTIFACTS_DEFAULT_LIMIT = 100', ARTIFACTS_DEFAULT_LIMIT === 100, ARTIFACTS_DEFAULT_LIMIT)
  }

  // ── ⑥ 空 / 坏数据 ⇒ [] 不抛 ──────────────────────────────────────────────
  {
    for (const [name, probe] of [
      ['空串', ''],
      ['undefined', undefined],
      ['null', null],
      ['纯空格', '   '],
    ]) {
      let threw = null
      let out
      try {
        out = await buildArtifactRows(probe)
      } catch (err) {
        threw = err
      }
      check(`⑥ dataRoot=${name} ⇒ [] 且不抛`, threw === null && Array.isArray(out) && out.length === 0, threw ? String(threw) : JSON.stringify(out))
    }

    const missing = join(newRoot('missing-root'), 'nope', 'deeper')
    setSessionsDataRoot(missing)
    setArtifactDataRoot(missing)
    let t2 = null
    let out2
    try {
      out2 = await buildArtifactRows(missing, 100)
    } catch (err) {
      t2 = err
    }
    check('⑥ dataRoot 目录不存在 ⇒ [] 且不抛', t2 === null && Array.isArray(out2) && out2.length === 0, t2 ? String(t2) : JSON.stringify(out2))

    const broken = newRoot('broken')
    mkdirSync(join(broken, 'sessions'), { recursive: true })
    mkdirSync(join(broken, 'artifacts'), { recursive: true })
    writeFileSync(join(broken, 'sessions', 'index.json'), '{"version":1,"items":[', 'utf8')
    writeFileSync(join(broken, 'artifacts', 'index.json'), 'not json at all', 'utf8')
    setSessionsDataRoot(broken)
    setArtifactDataRoot(broken)
    let t3 = null
    let out3
    try {
      out3 = await buildArtifactRows(broken, 100)
    } catch (err) {
      t3 = err
    }
    check('⑥ 坏 index.json ⇒ [] 且不抛', t3 === null && Array.isArray(out3) && out3.length === 0, t3 ? String(t3) : JSON.stringify(out3))
  }

  // ── ⑦ 脏 meta 行被跳过 ───────────────────────────────────────────────────
  {
    const root = newRoot('dirty')
    writeSessionIndex(root, [{ sessionId: 's1', relativeDir: 'd1', createdDate: '2026', folderName: 'd1', createdAt: T0, title: '会话' }])
    writeArtifactIndex(root, [
      meta('good', 's1', T0 + 100),
      { sessionId: 's1', format: 'document', title: 'no id', status: 'final', updatedAt: T0, sizeHint: 1 },
      { id: 'nosess', format: 'document', title: 'no session', status: 'final', updatedAt: T0, sizeHint: 1 },
      { id: 'nots', sessionId: 's1', format: 'document', title: 'no ts', status: 'final', sizeHint: 1 },
      { id: 'badts', sessionId: 's1', format: 'document', title: 'nan ts', status: 'final', updatedAt: Number.NaN, sizeHint: 1 },
    ])
    writeDoc(root, 'good', 's1')
    setSessionsDataRoot(root)
    setArtifactDataRoot(root)
    let threw = null
    let rows
    try {
      rows = await buildArtifactRows(root, 100)
    } catch (err) {
      threw = err
    }
    check('⑦ 四条脏/坏 meta 行全部跳过，只剩一条好行', threw === null && Array.isArray(rows) && rows.length === 1 && rows[0].artifactId === 'good', threw ? String(threw) : JSON.stringify(rows))

    // 索引里塞 null / 字符串 / 数组：artifact/store.ts#listArtifactMeta 自己的
    // sort（`b.updatedAt - a.updatedAt`）会在 null 上抛 —— 这里钉住「本模块把它
    // 收敛成 [] 且不抛」（活动页显空态，而不是白屏）。store 不属于本 lane。
    writeArtifactIndex(root, [null, 'x', [1, 2], meta('good', 's1', T0 + 100)])
    setArtifactDataRoot(root)
    let t2 = null
    let out2
    try {
      out2 = await buildArtifactRows(root, 100)
    } catch (err) {
      t2 = err
    }
    check('⑦ 索引里有 null/字符串/数组 ⇒ 不抛（降级成 []，活动页显空态）', t2 === null && Array.isArray(out2) && out2.length === 0, t2 ? String(t2) : JSON.stringify(out2))
  }
  // ── ⑧ 纯函数：脏行逐条过滤（不整批丢）+ 排序 / 裁剪 ──────────────────────
  {
    const raw = [
      meta('b', 's1', T0 + 200),
      null,
      'x',
      [1, 2, 3],
      42,
      { sessionId: 's1', updatedAt: T0, title: 'no id' },
      { id: 'noss', updatedAt: T0, title: 'no session' },
      { id: 'nots', sessionId: 's1', title: 'no ts' },
      { id: 'nnts', sessionId: 's1', updatedAt: Number.NaN, title: 'nan ts' },
      { id: 'strts', sessionId: 's1', updatedAt: String(T0), title: 'string ts' },
      { id: 'a', sessionId: 's1', updatedAt: T0 + 100, title: 'A' },
      meta('c', 's1', T0 + 300),
    ]
    let threw = null
    let out
    try {
      out = normalizeArtifactMeta(raw, 100)
    } catch (err) {
      threw = err
    }
    check('⑧ 八条脏行逐条跳过，好行一条不少（3 条）', threw === null && Array.isArray(out) && out.length === 3, threw ? String(threw) : JSON.stringify(out))
    check('⑧ 跳过之后顺序仍是最新在前（c → b → a）', out?.map((m) => m.id).join(',') === 'c,b,a', JSON.stringify(out?.map((m) => m.id)))
    check('⑧ 缺字段的字段值退回空串，不是 undefined / null',
      normalizeArtifactMeta([{ id: 'only', sessionId: 's1', updatedAt: T0 }], 100)[0]?.title === '' &&
        normalizeArtifactMeta([{ id: 'only', sessionId: 's1', updatedAt: T0 }], 100)[0]?.format === '' &&
        normalizeArtifactMeta([{ id: 'only', sessionId: 's1', updatedAt: T0 }], 100)[0]?.status === '',
      JSON.stringify(normalizeArtifactMeta([{ id: 'only', sessionId: 's1', updatedAt: T0 }], 100)[0]))
    check('⑧ limit 在排序之后裁剪（截最新三条）',
      normalizeArtifactMeta(raw, 3).map((m) => m.id).join(',') === 'c,b,a' &&
        normalizeArtifactMeta(raw, 1).map((m) => m.id).join(',') === 'c',
      JSON.stringify([normalizeArtifactMeta(raw, 3).map((m) => m.id), normalizeArtifactMeta(raw, 1).map((m) => m.id)]))
    check('⑧ 非数组入参 ⇒ []', normalizeArtifactMeta(null, 10).length === 0 && normalizeArtifactMeta('nope', 10).length === 0 && normalizeArtifactMeta({}, 10).length === 0)
    check('⑧ 同 ts 按 id 升序（确定性，与索引行序无关）', (() => {
      const same = [
        { id: 'z', sessionId: 's1', updatedAt: T0 },
        { id: 'a', sessionId: 's1', updatedAt: T0 },
        { id: 'm', sessionId: 's1', updatedAt: T0 },
      ]
      return normalizeArtifactMeta(same, 10).map((m) => m.id).join(',') === 'a,m,z'
    })())
  }
} finally {
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    } catch {
      /* 临时目录清不掉不算失败 */
    }
  }
}

console.log(`\nartifacts.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
