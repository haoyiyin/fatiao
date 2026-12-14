#!/usr/bin/env node
/**
 * library.selfcheck.mjs — issue #192 lane L4（资源库）的自检。
 *
 * run（仓库根）：
 *   node --import tsx apps/desktop/src/renderer/src/library/library.selfcheck.mjs
 *
 * 打的全是**真函数**（`./libraryRows.ts`）与**真文案**（`../i18n/i18n.ts` + 7 个 locale 包），
 * 再加两条源码级检查（页面必须只经 `state/artifactEvents.ts` 那一个桥订阅 / 空态不许用
 * antd `Empty`）。
 *
 * Mutation knobs（只影响本文件，绝不写回仓库）：
 *   FATIAO_LIB_MUT=documents-narrow     Documents 只认 spec 前半句的三个格式
 *                                       ⇒ ① 红（pdf/office/spreadsheet/sheet/deck 掉出文档）
 *   FATIAO_LIB_MUT=media-loose          播客正则丢掉 m4a
 *                                       ⇒ ② 红（podcast.m4a 落到 System files）
 *   FATIAO_LIB_MUT=media-overlap        Videos 也算进 System files
 *                                       ⇒ ③ 红（一个 .mp4 同时属于两栏）
 *   FATIAO_LIB_MUT=delete-lies          库外文件也按「文件会被删」的文案说
 *                                       ⇒ ⑤ 红（确认框对用户撒谎）
 *   FATIAO_LIB_MUT=missing-row-active   exists=false 的行仍然给 Rename/Download
 *                                       ⇒ ⑥ 红（§4.2 的降级规则被吃掉）
 *   FATIAO_LIB_MUT=live-keeps-deleted   `deleted:true` 当一次 meta 刷新处理
 *                                       ⇒ ⑧ 红（#157 的删除语义被吃掉）
 *   FATIAO_LIB_MUT=session-drops-row    会话被删 ⇒ 连行一起消失
 *                                       ⇒ ⑨ 红（§4.1「产物活得比会话久」被吃掉）
 *   FATIAO_LIB_MUT=drop-locale-pack     从 ar 包里删掉 `library.empty`
 *                                       ⇒ ⑩ 红（少一个包 / 少一个键必须当场被抓住）
 *   FATIAO_LIB_MUT=page-per-row-listener 页面源码改回逐行 `window.api.onArtifactChanged`
 *                                       ⇒ ⑪ 红（#162 的监听器爆炸）
 *   FATIAO_LIB_MUT=rail-system-pill     把底部 `System files` pill 加回左栏源码
 *                                       ⇒ ②b 红（#211 删了那条入口）
 *   FATIAO_LIB_MUT=orphan-system-key    给 ar 包塞一条孤儿 `library.filter.system`
 *                                       ⇒ ⑩ 红（反向 parity）
 *   FATIAO_LIB_MUT=preload-list-drops-params
 *                                       preload 的 `libraryList` 改回不转发参数
 *                                       ⇒ ⑬ 红（#249 的 Bot 过滤在半路上被丢掉）
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const MUT = process.env.FATIAO_LIB_MUT || ''

const rows = await import('./libraryRows.ts')
const { t, MESSAGE_KEYS } = await import('../i18n/i18n.ts')

let failures = 0
function check(name, fn) {
  try {
    fn()
    console.log(`PASS ${name}`)
  } catch (err) {
    failures += 1
    console.error(`FAIL ${name}: ${err && err.message}`)
  }
}

const row = (over = {}) => ({
  id: 'art_1',
  title: 'x',
  format: 'document',
  status: 'draft',
  updatedAt: 1,
  sessionId: 'sess_1',
  exists: true,
  sizeHint: 0,
  ...over,
})

/** 语料：`ArtifactFormat` 全 12 个成员 + 四种 `file` 卡片（视频 / 播客 / 文档 / 目录）。 */
const FORMATS = [
  'document',
  'word',
  'spreadsheet',
  'app',
  'image',
  'html',
  'pdf',
  'file',
  'office',
  'doc',
  'sheet',
  'deck',
]
const FILTERS = rows.LIBRARY_ALL_FILTERS.map((f) => f.id)

// ① 筛选映射表（逐格钉死）。Documents 那一栏**故意**比 spec 前半句宽：
//   spec 先写「Documents = document|word|doc」，随后一句「put pdf, office, spreadsheet,
//   sheet, deck under Documents and say so in the selfcheck」—— 这一格表格就是那个
//   「say so」：八个格式全部落在 documents，且 `file` 一个都不许落进来。
const EXPECTED = {
  document: ['all', 'documents'],
  word: ['all', 'documents'],
  doc: ['all', 'documents'],
  pdf: ['all', 'documents'],
  office: ['all', 'documents'],
  spreadsheet: ['all', 'documents'],
  sheet: ['all', 'documents'],
  deck: ['all', 'documents'],
  html: ['all', 'web'],
  app: ['all', 'web'],
  image: ['all', 'images'],
  // `file` 卡片按**名字**分流：媒体两栏各自吃掉对应扩展名，剩下的全归 System files。
  'file:clip.mp4': ['all', 'videos'],
  'file:clip.webm': ['all', 'videos'],
  'file:clip.mov': ['all', 'videos'],
  'file:clip.mkv': ['all', 'videos'],
  'file:clip.avi': ['all', 'videos'],
  'file:show.mp3': ['all', 'podcasts'],
  'file:show.wav': ['all', 'podcasts'],
  'file:show.m4a': ['all', 'podcasts'],
  'file:show.ogg': ['all', 'podcasts'],
  'file:show.flac': ['all', 'podcasts'],
  'file:notes.md': ['all', 'system'],
  // 路径卡片：`rowMediaName` 取的是 **basename**，所以这条钉的是「some/dir → dir」。
  'file:dir': ['all', 'system'],
  'file:noext': ['all', 'system'],
}
const keyOf = (r) => (r.format === 'file' ? `file:${rows.rowMediaName(r)}` : r.format)
const cellOf = (r) => (r.format === 'file' ? `file:${rows.rowMediaName(r)}` : r.format)

check('① 筛选映射表：每个格式/文件卡片落在且只落在它该落的那几栏', () => {
  const corpus = []
  // `file` 不在这张「按格式」的表里：它的归属看**名字**，由下面那 13 张具名卡片逐条钉。
  for (const f of FORMATS.filter((x) => x !== 'file')) {
    corpus.push(row({ id: `art_${f}`, format: f, title: `t-${f}` }))
  }
  for (const name of ['clip.mp4', 'clip.webm', 'clip.mov', 'clip.mkv', 'clip.avi',
    'show.mp3', 'show.wav', 'show.m4a', 'show.ogg', 'show.flac',
    'notes.md', 'some/dir', 'noext']) {
    corpus.push(row({ id: `art_file_${name}`, format: 'file', title: name, filePath: name }))
  }
  assert.equal(corpus.length, FORMATS.length - 1 + 13, '语料条数被改了')
  for (const r of corpus) {
    let hits = FILTERS.filter((f) => rows.matchesFilter(r, f))
    if (MUT === 'documents-narrow' && cellOf(r) !== 'file') {
      hits = hits.filter((f) => !(f === 'documents' && !['document', 'word', 'doc'].includes(r.format)))
    }
    if (MUT === 'media-loose' && r.format === 'file' && /\.m4a$/i.test(rows.rowMediaName(r))) {
      hits = hits.filter((f) => f !== 'podcasts')
      if (!hits.includes('system')) hits = [...hits, 'system']
    }
    if (MUT === 'media-overlap' && r.format === 'file' && rows.VIDEO_NAME_RE.test(rows.rowMediaName(r))) {
      hits = [...hits, 'system']
    }
    const want = EXPECTED[cellOf(r)]
    assert.ok(want, `语料里出现没登记的格子：${cellOf(r)}`)
    assert.deepEqual(hits.slice().sort(), want.slice().sort(), `${cellOf(r)} ⇒ ${hits.join('|')}（应为 ${want.join('|')}）`)
  }
  // 明写 spec 的后半句：这五个格式必须在 Documents 里，而不是散落到 System files。
  for (const f of ['pdf', 'office', 'spreadsheet', 'sheet', 'deck']) {
    const r = row({ format: f })
    assert.ok(rows.matchesFilter(r, 'documents'), `${f} 必须归 Documents（spec 后半句）`)
    assert.ok(!rows.matchesFilter(r, 'system'), `${f} 不许归 System files`)
  }
  // `all` 包含一切（含 file 卡片与已失效的行）。
  assert.ok(rows.matchesFilter(row({ format: 'file', filePath: 'a.txt', exists: false }), 'all'))
})

// ② System files 是「其余每一个 file」：既不重也不漏。
check('② System files 与媒体两栏互斥且覆盖全部 file 卡片', () => {
  const names = ['a.mp4', 'b.webm', 'c.mov', 'd.mkv', 'e.avi', 'f.mp3', 'g.wav', 'h.m4a', 'i.ogg', 'j.flac',
    'k.md', 'l.txt', 'm.zip', 'n', 'o.pdf', 'p.png', 'q.MP4', 'r.FLAC']
  for (const n of names) {
    const r = row({ format: 'file', filePath: n })
    const v = rows.matchesFilter(r, 'videos')
    const p = rows.matchesFilter(r, 'podcasts')
    const s = rows.matchesFilter(r, 'system')
    assert.ok(!(v && p) && !(v && s) && !(p && s), `${n} 同时落进两栏`)
    assert.ok(v || p || s, `${n} 哪一栏都不落（file 卡片必须有个家）`)
  }
})

// ②b 左栏只两组（#211：底部那条 `System files` pill 与 `library.filter.system` 都已删）。
check('②b 左栏恰好两组筛选，且页面源码不再有 System files 那条底部栏', () => {
  const groups = rows.LIBRARY_FILTER_GROUPS
  assert.equal(groups.length, 2, `左栏必须恰好两组，实际 ${groups.length}`)
  assert.deepEqual(
    groups.map((g) => g.filters.map((f) => f.id)),
    [['all', 'documents', 'web'], ['images', 'videos', 'podcasts']],
  )
  // 内部 id 仍然在（`matchesFilter(row,'system')` 与 ② 靠它），但它不进任何一组。
  assert.equal(rows.LIBRARY_SYSTEM_FILTER.id, 'system')
  assert.ok(!groups.some((g) => g.filters.some((f) => f.id === 'system')), 'system 不许出现在左栏组里')
  assert.ok(
    !rows.LIBRARY_MESSAGE_KEYS.includes('library.filter.system'),
    'library.filter.system 已从文案表里删掉（#211）',
  )

  const raw = readFileSync(join(here, 'LibraryPage.tsx'), 'utf8')
  const src = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !/^\s*(\/\/|\*)/.test(l))
    .join('\n')
  // knob：往**被分析的源码**里注入那条 pill —— 断言必须因此变红。
  const analyzed =
    MUT === 'rail-system-pill'
      ? src + '\n<div className="ft-library-group ft-library-group-bottom">{t(locale, LIBRARY_SYSTEM_FILTER.labelKey)}</div>\n'
      : src
  assert.ok(!/ft-library-group-bottom/.test(analyzed), '页面不许再渲染那条底部栏（#211）')
  assert.ok(!/LIBRARY_SYSTEM_FILTER/.test(analyzed), '页面不许再引用 LIBRARY_SYSTEM_FILTER（它只是内部 id）')
})
// #264 — lane1: library.filter.all = '所有' / 'All'
check('④ library.filter.all zh = "所有"', () => {
  return t('zh', 'library.filter.all') === '所有'
})
check('⑤ library.filter.all en = "All"', () => {
  return t('en', 'library.filter.all') === 'All'
})

// ③ 搜索只搜标题，大小写不敏感，两端去空格。
check('③ 搜索只按标题过滤（不改筛选语义）', () => {
  const corpus = [
    row({ id: 'a', title: 'Quarterly Report', format: 'document' }),
    row({ id: 'b', title: 'demo.mp4', format: 'file', filePath: 'demo.mp4' }),
    row({ id: 'c', title: '  ', format: 'html' }),
  ]
  assert.deepEqual(rows.filterRows(corpus, 'all', 'report').map((r) => r.id), ['a'])
  assert.deepEqual(rows.filterRows(corpus, 'all', '  REPORT  ').map((r) => r.id), ['a'])
  assert.deepEqual(rows.filterRows(corpus, 'videos', 'demo').map((r) => r.id), ['b'])
  assert.deepEqual(rows.filterRows(corpus, 'all', 'demo').map((r) => r.id), ['b'], '搜索不许越过当前筛选')
  assert.deepEqual(rows.filterRows(corpus, 'all', '   ').map((r) => r.id), ['a', 'b', 'c'], '空查询＝不过滤')
  // 排序：updatedAt 降序（新→旧），与主进程同一条口径。
  const sorted = rows.filterRows([row({ id: 'x', updatedAt: 5 }), row({ id: 'y', updatedAt: 9 })], 'all', '')
  assert.deepEqual(sorted.map((r) => r.id), ['y', 'x'])
})

// ③b issue #233：标题没命中、但正文命中的产物也要留下（bodyIds）——筛选仍然生效。
check('③b 正文命中集合并入标题结果，且不越过筛选（#233）', () => {
  // knob：模拟「有人把 filterRows 的 bodyIds 参数丢掉」——下面第一条断言必须变红。
  const filterBody =
    MUT === 'body-ignored'
      ? (c, f, q) => rows.filterRows(c, f, q)
      : (c, f, q, b) => rows.filterRows(c, f, q, b)
  const corpus = [
    row({ id: 'a', title: 'Quarterly Report', format: 'document' }),
    row({ id: 'b', title: 'demo.mp4', format: 'file', filePath: 'demo.mp4' }),
    row({ id: 'c', title: 'notes', format: 'document' }),
  ]
  const body = new Set(['c'])
  assert.deepEqual(filterBody(corpus, 'all', 'budget', body).map((r) => r.id), ['c'], '正文命中放行')
  assert.deepEqual(filterBody(corpus, 'all', 'budget', new Set()).map((r) => r.id), [], '无正文命中＝标题路径不变')
  assert.deepEqual(filterBody(corpus, 'videos', 'budget', body).map((r) => r.id), [], '正文命中不许越过筛选')
  assert.deepEqual(filterBody(corpus, 'all', 'report', new Set()).map((r) => r.id), ['a'], '标题命中仍是标题命中')
  assert.deepEqual(filterBody(corpus, 'all', 'report', new Set(['a'])).map((r) => r.id), ['a'])
  // 排序仍走 updatedAt（与 ③ 同口径）。
  const sortedBody = filterBody(
    [row({ id: 'x', title: 'x', updatedAt: 5 }), row({ id: 'y', title: 'y', updatedAt: 9 })],
    'all',
    'zzz',
    new Set(['x', 'y']),
  )
  assert.deepEqual(sortedBody.map((r) => r.id), ['y', 'x'])
})

// ④ 行的第二行文案 = `format · status · updatedAt`，标签与活动页同一张表。
check('④ 行内标签复用活动页那张表（12 个格式全覆盖，不新建第二套）', () => {
  // knob：模拟「有人另建了一套 library.format.* 标签表」—— 下面的断言必须因此变红。
  const labelKey = MUT === 'format-fallback' ? (f) => `library.format.${f}` : rows.formatLabelKey
  for (const f of FORMATS) {
    const key = labelKey(f)
    assert.ok(MESSAGE_KEYS.has(key), `formatLabelKey('${f}') 指向一个不存在的键：${key}`)
    assert.ok(t('zh', key).length > 0 && t('en', key).length > 0, `${key} 文案为空`)
    assert.ok(key.startsWith('activity.artifact.format.'), `格式标签必须来自活动页那张表：${key}`)
  }
  assert.equal(rows.formatLabelKey('file'), 'activity.artifact.format.file')
  assert.equal(rows.formatLabelKey('nonsense'), 'activity.artifact.format.file', '脏格式必须落回「文件」')
  for (const s of ['draft', 'final']) {
    const key = rows.statusLabelKey(s)
    assert.ok(MESSAGE_KEYS.has(key) && t('en', key).length > 0, `${key} 文案为空`)
  }
  assert.equal(rows.statusLabelKey('weird'), 'activity.artifact.status.draft')
  // 分隔符 + 三格都非空（空标题、0 时间戳也不许 throw / 不许留空）。
  const labels = rows.rowLabelKeys(row({}))
  assert.ok(t('en', labels.formatKey) && t('en', labels.statusKey))
  assert.equal(rows.ROW_META_SEPARATOR, ' · ')
  assert.ok(rows.formatLibraryDate(0, 'en').length > 0)
  // 非法 locale 不许 RangeError（活动页踩过同一个坑）。
  assert.ok(rows.formatLibraryDate(1700000000000, 'not a locale!!').length > 0)
})

// ⑤ 删除确认必须说真话（§L4 / §4.4）。
check('⑤ 删除确认：库内的念真文件名，库外只说「注销、文件保留」', () => {
  const doc = row({ id: 'd', title: '报告', format: 'document' })
  const inside = row({ id: 'i', title: 'clip', format: 'file', filePath: 'clip.mp4' })
  const outside = row({ id: 'o', title: 'spec', format: 'file', filePath: 'spec.docx' })

  const pDoc = rows.deleteConfirmPlan(doc, { fileName: null, fileKept: false, fileExists: false })
  assert.equal(pDoc.key, 'library.deleteConfirm')
  assert.equal(pDoc.name, '报告', '没有真文件的行要念标题')
  assert.equal(pDoc.removesFile, false, '纯文档没有「会被删掉的文件」可念')

  const pIn = rows.deleteConfirmPlan(inside, { fileName: 'clip.mp4', fileKept: false, fileExists: true })
  assert.equal(pIn.key, 'library.deleteConfirm')
  assert.equal(pIn.name, 'clip.mp4', '确认框必须念出真正会被删掉的文件名')
  assert.equal(pIn.removesFile, true)

  let pOut = rows.deleteConfirmPlan(outside, { fileName: 'spec.docx', fileKept: true, fileExists: true })
  if (MUT === 'delete-lies') {
    pOut = { key: 'library.deleteConfirm', name: 'spec.docx', removesFile: true }
  }
  assert.equal(pOut.key, 'library.deleteConfirmKept', '库外的文件不会被删：文案必须换成「注销、保留」')
  assert.equal(pOut.removesFile, false)

  // 探针失败（null）时**保守**：绝不谎报「文件会被删掉」。
  const pNull = rows.deleteConfirmPlan(inside, null)
  assert.equal(pNull.key, 'library.deleteConfirm')
  assert.equal(pNull.removesFile, false, '拿不到文件信息时不许断言「文件会被删」')
  assert.equal(pNull.name, 'clip', '退回标题')

  // 两条文案都必须真的存在且占位符是 {name}。
  for (const key of ['library.deleteConfirm', 'library.deleteConfirmKept', rows.BATCH_DELETE_KEY]) {
    for (const loc of ['zh', 'en']) {
      const s = t(loc, key)
      assert.ok(s.length > 0, `${key} 在 ${loc} 里是空的`)
      assert.ok(/\{(name|n)\}/.test(s), `${key}@${loc} 必须带一个占位符：${s}`)
    }
  }
  assert.ok(t('en', rows.BATCH_DELETE_KEY, { n: 3 }).includes('3'), '批删文案必须把条数念出来')
  // 主进程返回 fileKept ⇒ 页面要能说出来。
  assert.equal(rows.fileKeptNotice({ deleted: 1, failed: [], fileKept: true, fileKeptIds: ['o'] }), true)
  assert.equal(rows.fileKeptNotice({ deleted: 1, failed: [], fileKept: false, fileKeptIds: [] }), false)
  assert.equal(rows.fileKeptNotice(null), false)
})

// ⑥ 已失效的行（exists=false）：禁用 + 菜单只剩 Delete（§4.2）。
check('⑥ exists=false：整行不可打开，菜单只剩 Modified + Delete', () => {
  const alive = row({ exists: true })
  const gone = row({ exists: false })
  assert.equal(rows.rowIsOpenable(alive), true)
  assert.equal(rows.rowIsOpenable(gone), false)
  let goneMenu = rows.rowMenuItems(gone)
  if (MUT === 'missing-row-active') {
    goneMenu = rows.rowMenuItems(alive)
  }
  assert.deepEqual(goneMenu.map((i) => i.action), ['modified', 'delete'], `失效行只剩 Delete，实际：${goneMenu.map((i) => i.action)}`)
  assert.equal(goneMenu[0].disabled, true, 'Modified 是一条说明，不是动作')
  assert.equal(goneMenu[1].disabled, false, '失效行必须还能删（这就是它清出去的唯一出口）')
  const aliveMenu = rows.rowMenuItems(alive)
  assert.deepEqual(aliveMenu.map((i) => i.action), ['modified', 'rename', 'download', 'delete'])
  assert.ok(aliveMenu.every((i) => i.disabled === (i.action === 'modified')), '活行的三个动作都可点')
  // 状态那一格换成活动页已有的「已失效」。
  assert.equal(rows.rowLabelKeys(gone).statusKey, 'activity.artifact.missing')
  assert.equal(rows.rowLabelKeys(alive).statusKey, 'activity.artifact.status.draft')
})

// ⑦ IPC 信封（三种形状都吃；坏数据只弄坏它自己那一行）。
check('⑦ 信封与消毒：三种形状都吃，坏行自己掉，不 throw', () => {
  const a = rows.unwrapList({ ok: true, value: { items: [{ id: '1', title: 'a', format: 'pdf', status: 'final', updatedAt: 3, sessionId: 's', sessionTitle: 'T', exists: true, sizeHint: 2 }] } })
  assert.ok(a.ok && a.value.length === 1 && a.value[0].sessionTitle === 'T')
  const b = rows.unwrapList({ ok: true, value: [{ id: '2', title: 'b', format: 'html', status: 'draft', updatedAt: 1, sessionId: 's', exists: true, sizeHint: 0 }] })
  assert.ok(b.ok && b.value.length === 1)
  const c = rows.unwrapList([{ id: '3', title: 'c', format: 'file', status: 'draft', updatedAt: 1, sessionId: 's', exists: false, sizeHint: 0 }])
  assert.ok(c.ok && c.value.length === 1 && c.value[0].exists === false)
  const mixed = rows.unwrapList({ ok: true, value: { items: [{ id: 'ok' }, null, 42, { noId: true }, { id: '' }] } })
  assert.ok(mixed.ok && mixed.value.length === 1, '只有认得出的行留下')
  assert.equal(rows.unwrapList({ ok: false, message: 'nope' }).ok, false)
  assert.equal(rows.unwrapList(undefined).ok, false)
  assert.equal(rows.unwrapValue({ ok: true, value: { deleted: 1 } }).ok, true)
  assert.equal(rows.unwrapValue('junk').ok, false)
  // 会话条目已被删除时 `sessionTitle` 这个字段**不出现**（§4.1），消毒后仍是 undefined。
  const noTitle = rows.normalizeRows([{ id: '4', format: 'document', title: 'x', status: 'draft', updatedAt: 1, sessionId: 'gone', exists: true, sizeHint: 1 }])[0]
  assert.equal('sessionTitle' in noTitle, false)
  assert.equal(noTitle.exists, true, 'exists 缺省＝行有效（只有明确 false 才禁用）')
})

// ⑧ 实时：`deleted: true` 是**移除**，不是刷新（#157）。
check('⑧ artifact:changed 的 deleted:true 把行删掉；meta 推送就地补丁', () => {
  const base = [row({ id: 'a', title: 'A' }), row({ id: 'b', title: 'B' })]
  // knob：把「删除」当成一次普通的 meta 刷新（行留着）—— 下面的断言必须因此变红。
  const kept = MUT === 'live-keeps-deleted' ? { rows: base, refetch: false } : null
  const del = kept ?? rows.applyArtifactEvent(base, { artifactId: 'a', deleted: true })
  assert.deepEqual(del.rows.map((r) => r.id), ['b'], 'deleted:true 必须移除这一行')
  assert.equal(del.refetch, false)
  const delById = kept ?? rows.applyArtifactEvent(base, { id: 'a', deleted: true })
  assert.deepEqual(delById.rows.map((r) => r.id), ['b'], '只带 id 的删除推送同样要生效')
  const patched = rows.applyArtifactEvent(base, { artifactId: 'b', meta: { title: 'B2', status: 'final', updatedAt: 99 } })
  assert.equal(patched.rows.find((r) => r.id === 'b').title, 'B2')
  assert.equal(patched.rows.find((r) => r.id === 'b').status, 'final')
  assert.equal(patched.rows.find((r) => r.id === 'b').updatedAt, 99)
  assert.equal(patched.rows.find((r) => r.id === 'a').title, 'A', '不许顺手改到别的行')
  assert.equal(patched.rows.length, 2)
  assert.equal(rows.applyArtifactEvent(base, { artifactId: 'zz', meta: { title: 'new' } }).refetch, true, '库里没有的 id ⇒ 让页面重拉一次')
  assert.equal(rows.applyArtifactEvent(base, {}).refetch, false, '没有 id 的推送就当没发生')
  assert.equal(rows.applyArtifactEvent(base, null).rows.length, 2)
})

// ⑨ 会话删除：行**留下**，只是 sessionTitle 没了（§4.1）。
check('⑨ session:changed deleted:true 只摘掉 sessionTitle，行必须活着', () => {
  const base = [row({ id: 'a', sessionId: 's1', sessionTitle: '会话一' }), row({ id: 'b', sessionId: 's2', sessionTitle: '会话二' })]
  let next = rows.applySessionEvent(base, { sessionId: 's1', deleted: true })
  if (MUT === 'session-drops-row') next = next.filter((r) => r.sessionId !== 's1')
  assert.equal(next.length, 2, '会话没了 ≠ 产物没了')
  assert.equal('sessionTitle' in next[0], false)
  assert.equal(next[1].sessionTitle, '会话二', '别的会话不许被牵连')
  assert.equal(next[0].exists, true, '会话删除不许把行标成失效')
  const renamed = rows.applySessionEvent(base, { sessionId: 's1', title: '新名字' })
  assert.equal(renamed[0].sessionTitle, '新名字')
  assert.equal(rows.applySessionEvent(base, {}).length, 2, '没有 sessionId 的推送就当没发生')
})

// ⑩ i18n 键覆盖：页面用到的每一个键都要在 base 字典里，且 7 个包一个不缺、占位符一致。
const PACKS = ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']
const placeholders = (s) => (String(s).match(/\{[a-zA-Z0-9_]+\}/g) || []).slice().sort().join(',')

check('⑩ library.* 键覆盖：zh/en 两份 base 字典 + 7 个 locale 包全都有，占位符逐字一致', () => {
  const keys = rows.LIBRARY_MESSAGE_KEYS
  assert.ok(Array.isArray(keys) && keys.length >= 18, `键表短得不像话（${keys.length}）——spec 说 ~18`)
  const packs = {}
  for (const code of PACKS) {
    const file = join(here, '../../../../resources/plugins', `locale-${code}`, 'hostLocales.json')
    const json = JSON.parse(readFileSync(file, 'utf8'))
    packs[code] = json[code] ?? {}
  }
  if (MUT === 'drop-locale-pack') delete packs.ar['library.empty']
  if (MUT === 'orphan-system-key') packs.ar['library.filter.system'] = 'ملفات النظام'
  for (const key of keys) {
    assert.ok(MESSAGE_KEYS.has(key), `i18n.ts 里没有这个键：${key}`)
    const zhStr = t('zh', key)
    const enStr = t('en', key)
    assert.ok(zhStr.length > 0, `${key} 的 zh 文案为空`)
    assert.ok(enStr.length > 0, `${key} 的 en 文案为空`)
    assert.notEqual(zhStr, key, `${key} 落到了「键名兜底」＝没登记`)
    const ph = placeholders(zhStr)
    assert.equal(placeholders(enStr), ph, `${key} 的 en 占位符与 zh 不一致`)
    for (const code of PACKS) {
      const s = packs[code][key]
      assert.ok(typeof s === 'string' && s.length > 0, `${code} 包缺 ${key}`)
      assert.equal(placeholders(s), ph, `${code}/${key} 占位符与 zh 不一致：${s}`)
      // AGENTS.md §8：宿主文案里不许出现小写 fatiao（zh 基线本来就过不了这条，跳过基线）。
      assert.ok(!/fatiao/.test(s), `${code}/${key} 出现小写 fatiao`)
    }
  }
  // 两个必须分开说的键不许写成同一句话。
  assert.notEqual(t('en', 'library.deleteConfirm'), t('en', 'library.deleteConfirmKept'))
  // 反向 parity（#211）：`library.filter.system` 已从 union / base 字典 / 页面里删掉，
  // 任何一个还带着这条孤儿键的包都必须当场被抓住。
  assert.ok(!MESSAGE_KEYS.has('library.filter.system'), 'i18n.ts 里还留着 library.filter.system')
  for (const code of PACKS) {
    assert.ok(
      !Object.prototype.hasOwnProperty.call(packs[code], 'library.filter.system'),
      `${code} 包里还留着孤儿键 library.filter.system`,
    )
  }
})

// ⑪ 页面的接线（源码级）：只经 artifactEvents 那一个桥；空态不用 antd Empty / Spin。
check('⑪ LibraryPage：单桥订阅、无逐行 onArtifactChanged、空态只有 .ft-empty-line', () => {
  const raw = readFileSync(join(here, 'LibraryPage.tsx'), 'utf8')
  // 注释里会**提到**那条禁线（说明为什么不能那么写），所以源码级断言先剥掉块注释与整行注释再跑。
  const src = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !/^\s*(\/\/|\*)/.test(l))
    .join('\n')
  assert.match(src, /from '\.\.\/state\/artifactEvents'/, '必须从 state/artifactEvents import 桥')
  assert.match(src, /subscribeArtifactChanged\(/, '必须调用 subscribeArtifactChanged')
  // knob：往**被分析的源码**里注入一条逐行监听（而不是放宽断言）—— 断言必须因此变红。
  const analyzed = MUT === 'page-per-row-listener'
    ? src + '\nconst off = window.api.onArtifactChanged((p) => setRows((c) => applyArtifactEvent(c, p).rows))\n'
    : src
  assert.ok(!/window\.api\.onArtifactChanged/.test(analyzed), '绝不逐行挂 window.api.onArtifactChanged（#162）')
  assert.equal((src.match(/subscribeArtifactChanged\(/g) || []).length, 1, '全页只许有一个 artifact 订阅点')
  assert.match(src, /window\.api\.onSessionsChanged/, '必须订阅 session:changed（§4.1）')
  assert.match(src, /className="ft-empty-line"/, '空态必须是 .ft-empty-line 一行文字')
  assert.ok(!/<Empty\b/.test(src), '不许用 antd Empty 插画（flatSurfaces (b)）')
  assert.ok(!/<Spin\b/.test(src), '冷启动不许转圈')
  assert.ok(!/console\.error/.test(src), '页面自己不往控制台打错（冷启动空库不许有 console 噪声）')
  assert.match(src, /window\.api\s*\.\s*libraryList\(/)
  assert.match(src, /window\.api\s*\.\s*libraryFileInfo\(/, '确认框必须问一次真文件名')
  assert.match(src, /window\.api\s*\.\s*libraryDelete\(/)
  assert.match(src, /window\.api\s*\.\s*libraryDownload\(/)
  assert.match(src, /window\.api\s*\.\s*libraryRename\(/)
  assert.match(src, /trigger=\{\['contextMenu'\]\}/, '右键菜单')
  assert.match(src, /onCreate/, '+ 走 AppShell 的三段 timeout')
  // #213：这一页自己挂编辑器（`openArtifactId` + 返回箭头），**不**跳 chat。
  assert.match(src, /import ArtifactEditorShell from '\.\.\/output\/editors\/ArtifactEditorShell'/, '必须挂内置编辑器')
  assert.match(src, /<ArtifactEditorShell/, '必须渲染 ArtifactEditorShell')
  assert.match(src, /artifactId=\{openArtifactId\}/, '编辑器的 artifactId 来自本页 state')
  assert.ok(!/onOpenArtifact/.test(analyzed), '页面不许再有 onOpenArtifact（不再跳会话）')
  assert.ok(!/ui\/selectArtifact/.test(src), '资源库路径不许 dispatch ui/selectArtifact')
  assert.ok(!/setMainView/.test(src), '资源库路径不许切主视图')
})

check('⑫ AppShell / preload / 主进程接线在位（一处断链就红）', () => {
  const shell = readFileSync(join(here, '../layout/AppShell.tsx'), 'utf8')
  // #252: the union moved to layout/mainView.ts (AppShell + BotRail + LeftSidebar share
  // it), so look there and require AppShell to import THAT type.
  const views = readFileSync(join(here, '../layout/mainView.ts'), 'utf8')
  assert.match(views, /export type MainView =(?:\s*\|[^;]*?){1,}'library'/, "MainView 必须含 'library'")
  assert.match(shell, /import type \{ MainView \} from '\.\/mainView'/, 'AppShell 必须用共享的 MainView')
  assert.match(shell, /<LibraryPage/, 'LibraryPage 必须真的被渲染')
  assert.match(shell, /session\/select', sessionId: (?:MAIN_CHAT_ID|mainChatId\()/, '+ 要选中主 chat')
  assert.match(shell, /t\(settings\.locale, 'library\.createTemplate'\)/, '+ 填的是 library.createTemplate')
  // `+` 必须复用同一条三段 timeout（0/50/150）：handler 只负责选键与转交，
  // 阶梯在那个共享 helper 里（#210 合并成一份；名字不钉，钉的是「不直调 requestComposerFill」）。
  assert.match(
    shell,
    /const handleCreateArtifact = useCallback\(\(\) => \{\s*(?!requestComposerFill)\w+\(t\(settings\.locale, 'library\.createTemplate'\)\)/,
    '+ 必须转交给共享的填字 helper（自己直填就是丢掉阶梯）',
  )
  assert.match(
    shell,
    /window\.setTimeout\(fill, 0\)[\s\S]{0,200}?window\.setTimeout\(fill, 50\)[\s\S]{0,200}?window\.setTimeout\(fill, 150\)/,
    '+ 的三段 timeout 阶梯（0/50/150）必须仍在',
  )
  // #213：资源库自己开编辑器 ⇒ AppShell 那份跳 chat 的 handler 必须消失；
  // 活动页那份（真正要切会话的）仍然 dispatch `ui/selectArtifact`。
  assert.ok(!/handleOpenLibraryArtifact/.test(shell), 'handleOpenLibraryArtifact 必须已删（资源库不再跳 chat）')
  assert.ok(!/onOpenArtifact=\{handleOpenLibraryArtifact\}/.test(shell))
  assert.match(
    shell,
    /const handleOpenActivityArtifact = useCallback\([\s\S]{0,900}?ui\/selectArtifact/,
    '活动页那份 handler 仍然要 dispatch ui/selectArtifact',
  )
  const preload = readFileSync(join(here, '../../../preload/index.ts'), 'utf8')
  for (const m of ['libraryList', 'libraryFileInfo', 'libraryDelete', 'libraryDownload', 'libraryRename']) {
    assert.ok(preload.includes(`${m}:`), `preload 缺 ${m}`)
  }
  assert.ok(!/on\('library:changed'/.test(preload), '不新增推送通道：实时走 artifact:changed')
  const envd = readFileSync(join(here, '../env.d.ts'), 'utf8')
  for (const m of ['libraryList', 'libraryFileInfo', 'libraryDelete', 'libraryDownload', 'libraryRename']) {
    assert.ok(envd.includes(`${m}:`), `env.d.ts 缺 ${m} 的声明`)
  }
  const main = readFileSync(join(here, '../../../main/index.ts'), 'utf8')
  assert.match(main, /registerLibraryIpc\(/, '主进程必须注册一次')
  assert.equal((main.match(/registerLibraryIpc\(/g) || []).length, 1, '只许一个调用点')
  const ipc = readFileSync(join(here, '../../../main/library/ipc.ts'), 'utf8')
  for (const ch of ['library:list', 'library:fileInfo', 'library:delete', 'library:download', 'library:rename']) {
    assert.ok(ipc.includes(`'${ch}'`), `主进程缺 ${ch}`)
  }
  assert.match(ipc, /assertSafeArtifactId/, '收 id 处必须过 assertSafeArtifactId')
  assert.match(ipc, /isTrustedSender/, '必须过发送方闸门')
  assert.match(ipc, /deleted: true/, '删除必须广播 deleted:true（#157）')
  assert.ok(!/loadArtifact\([^)]*\)[\s\S]{0,200}?\.map\(/.test(ipc.split('library:delete')[0].slice(0, 1200)), 'list 不许逐行解析 doc')
})

check('⑬ libraryList 把可选的 { botId } 转发到 library:list（#249）', () => {
  const preload = readFileSync(join(here, '../../../preload/index.ts'), 'utf8')
  // knob：把 preload 改回「不接参数、不转发」—— 下面两条断言必须因此变红。
  const analyzed = MUT === 'preload-list-drops-params'
    ? preload.replace(/libraryList:[\s\S]*?ipcRenderer\.invoke\('library:list'[^)]*\)/, "libraryList: (): Promise<unknown> => ipcRenderer.invoke('library:list'),")
    : preload
  // 声明接受 params（`{}` / undefined ＝ 全部 Bot，老调用方一字不改）…
  assert.match(analyzed, /libraryList:\s*\(\s*params\?:\s*\{\s*botId\?:\s*string\s*\}\s*\)/, 'preload 的 libraryList 必须接受可选 params')
  // …并且真的把它交给主进程：漏这一句，页面的 Bot 过滤会静默变成「全部 Bot」。
  assert.match(analyzed, /ipcRenderer\.invoke\('library:list',\s*params\)/, 'preload 必须把 params 转发给 library:list')
  // env.d.ts 的声明与 preload 同形（渲染端按它写代码）。
  const envd = readFileSync(join(here, '../env.d.ts'), 'utf8')
  assert.match(envd, /libraryList:\s*\(params\?:\s*\{\s*botId\?:\s*string\s*\}\s*\)/, 'env.d.ts 的 libraryList 也必须接受可选 params')
  // 消费端仍在（主进程 schema 收 botId），三处缺一处就是断链。
  const ipc = readFileSync(join(here, '../../../main/library/ipc.ts'), 'utf8')
  assert.match(ipc, /ListParamsSchema\s*=\s*z\.object\(\{\s*botId:/, 'library:list 的 schema 必须仍然收 botId')
  // 页面那一路不传参数（全部 Bot）——不传＝undefined，主进程按 `{}` 处理。
  assert.match(readFileSync(join(here, 'LibraryPage.tsx'), 'utf8'), /window\.api\s*\.\s*libraryList\(\)/, '页面默认调用保持无参（全部 Bot）')
})

console.log(MUT ? `\nlibrary.selfcheck: knob FATIAO_LIB_MUT=${MUT}` : '\nlibrary.selfcheck: no knob (green run)')
if (failures > 0) {
  console.error(`${failures} assertion(s) failed`)
  process.exit(1)
}
console.log('library.selfcheck: ALL PASSED')
