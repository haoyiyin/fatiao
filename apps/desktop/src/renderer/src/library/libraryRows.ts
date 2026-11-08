/**
 * libraryRows.ts — 资源库页（issue #192 lane L4）的全部**判定逻辑**。
 *
 * 这个文件必须是纯的：不 import React / antd / i18n 模块本身，不碰 `window.api`，
 * 不读存储。`library.selfcheck.mjs` 直接 import 这些函数在 node 里跑真值表。
 * 文案在这里只以 **i18n key + vars** 的形式出现（与 `state/sidebarRows.ts` 第 7 条
 * 断言同一条规矩：行内文案由调用方负责），这样 gate 才能钉住「哪个键配哪条数据」。
 *
 * 覆盖三件事：
 *   1. 筛选映射表（spec §Lane L4「Format → filter mapping」）：
 *      Documents = document|word|doc，**外加** pdf|office|spreadsheet|sheet|deck
 *      （spec 明确要求把后者并进来，并要在自检里说明）；
 *      Web artifacts = html|app；Images = image；
 *      Videos / Podcasts = `file` 里名字匹配视频/音频扩展名的那两拨；
 *      System files = **其余每一个** `file`（媒体两拨都不再出现在这里，不重不漏）。
 *   2. 删除的两条降级规则（§L4 / §4.2 / §4.4）：
 *      库外的真文件 ⇒ 「文件保留、只注销行」的文案；行已失效（exists=false）⇒ 只给 Delete。
 *   3. 这一页用到的 i18n 键清单（`LIBRARY_MESSAGE_KEYS`），给 parity gate 当靶子。
 */

/** 主进程 `main/library/ipc.ts#LibraryRow` 的渲染端镜像（同构，字段一个不多一个不少）。 */
export interface LibraryRow {
  id: string
  title: string
  /** `ArtifactFormat` 原样透传：document|word|spreadsheet|app|image|html|pdf|file|office|doc|sheet|deck。 */
  format: string
  /** 'draft' | 'final'。 */
  status: string
  updatedAt: number
  /** 可以指向一个**已被删除**的会话（§4.1）：行仍然列出，只是 `sessionTitle` 缺席。 */
  sessionId: string
  sessionTitle?: string
  /** false ⇒ 整行禁用，只提供 Delete（§4.2）。 */
  exists: boolean
  sizeHint: number
  /** 拥有的真文件名（basename）。`library:list` 不填；`library:rename` 返回的行里填。 */
  filePath?: string
  /** 文件在 `library/` 外面（projectPath 会话）⇒ 删除保留文件。 */
  fileKept?: boolean
}

/** `library:fileInfo` 的应答（删除确认框按需取一次）。 */
export interface LibraryFileInfo {
  fileName: string | null
  fileKept: boolean
  fileExists: boolean
}

export type LibraryFilterId =
  | 'all'
  | 'documents'
  | 'web'
  | 'images'
  | 'videos'
  | 'podcasts'
  | 'system'

export interface LibraryFilterDef {
  id: LibraryFilterId
  /** 左栏 pill 与右栏标题共用的键。 */
  labelKey: string
}

export interface LibraryFilterGroup {
  titleKey: string
  filters: LibraryFilterDef[]
}

/**
 * Documents 那一栏的格式集合。
 *
 * spec §Lane L4 的原话是「Documents = `document|word|doc`」，紧接着一句
 * 「put `pdf`, `office`, `spreadsheet`, `sheet`, `deck` under `Documents` and say so
 * in the selfcheck」—— 这条注释就是那个「say so」，`library.selfcheck.mjs` 的表断言
 * 逐条钉住这 8 个格式。**不**把 `file` 并进来（哪怕它是 .pdf 落盘的文件卡片：那属于
 * System files / 媒体，见下）。
 */
export const DOCUMENT_FORMATS: readonly string[] = [
  'document',
  'word',
  'doc',
  'pdf',
  'office',
  'spreadsheet',
  'sheet',
  'deck',
]

/** Web artifacts = `html|app`（spec 原文）。 */
export const WEB_FORMATS: readonly string[] = ['html', 'app']

/** Videos / Podcasts 的判定只看**名字**（spec 的两条正则，逐字照抄，不许加宽）。 */
export const VIDEO_NAME_RE = /\.(mp4|webm|mov|mkv|avi)$/i
export const PODCAST_NAME_RE = /\.(mp3|wav|m4a|ogg|flac)$/i

/** 左栏的两组（`System files` 不再有任何入口：#211 删了底部那条 pill）。 */
export const LIBRARY_FILTER_GROUPS: LibraryFilterGroup[] = [
  {
    titleKey: 'library.group.artifacts',
    filters: [
      { id: 'all', labelKey: 'library.filter.all' },
      { id: 'documents', labelKey: 'library.filter.documents' },
      { id: 'web', labelKey: 'library.filter.web' },
    ],
  },
  {
    titleKey: 'library.group.media',
    filters: [
      { id: 'images', labelKey: 'library.filter.images' },
      { id: 'videos', labelKey: 'library.filter.videos' },
      { id: 'podcasts', labelKey: 'library.filter.podcasts' },
    ],
  },
]

/**
 * 内部筛选 id（仍归 `matchesFilter` 用），**不**在左栏渲染也不会出现在任何文案表里 ——
 * #211 把底部那条 `System files` pill 删了，但这条判定语义保留（`matchesFilter(row,'system')`
 * 与 ② 的自检不动）。
 */
export const LIBRARY_SYSTEM_FILTER: LibraryFilterDef = {
  id: 'system',
  labelKey: 'library.filter.system',
}

/** 全部筛选（含内部那条不渲染的 `system`）；左栏只按组渲染，所以它是后者唯一的使用者。 */
export const LIBRARY_ALL_FILTERS: LibraryFilterDef[] = [
  ...LIBRARY_FILTER_GROUPS[0].filters,
  ...LIBRARY_FILTER_GROUPS[1].filters,
  LIBRARY_SYSTEM_FILTER,
]

export function filterLabelKey(id: LibraryFilterId): string {
  const hit = LIBRARY_ALL_FILTERS.find((f) => f.id === id)
  return hit ? hit.labelKey : 'library.filter.all'
}

/** 一个 `file` 卡片能不能算「媒体」，看的是它的**名字**：真文件名优先，否则用标题。 */
export function rowMediaName(row: LibraryRow): string {
  const raw = typeof row.filePath === 'string' && row.filePath ? row.filePath : row.title
  const leaf = String(raw).split(/[\\/]/).filter((s) => s !== '' && s !== '.' && s !== '..').pop() ?? ''
  return leaf
}

/**
 * 一行属不属于某个筛选。`all` 包含**一切**（含 `file`，媒体与否都算）。
 * 三条媒体/系统规则互斥且覆盖全部 `file`：`videos` ∪ `podcasts` ∪ `system` = 所有 `file`，
 * 两两不相交（自检 ③ 拿语料验这一点）。
 */
export function matchesFilter(row: LibraryRow, filter: LibraryFilterId): boolean {
  switch (filter) {
    case 'all':
      return true
    case 'documents':
      return DOCUMENT_FORMATS.includes(row.format)
    case 'web':
      return WEB_FORMATS.includes(row.format)
    case 'images':
      return row.format === 'image'
    case 'videos':
      return row.format === 'file' && VIDEO_NAME_RE.test(rowMediaName(row))
    case 'podcasts':
      return row.format === 'file' && PODCAST_NAME_RE.test(rowMediaName(row))
    case 'system':
      return (
        row.format === 'file' &&
        !VIDEO_NAME_RE.test(rowMediaName(row)) &&
        !PODCAST_NAME_RE.test(rowMediaName(row))
      )
  }
}

/** 搜索只搜标题（spec：`Search` input filtering by title）。大小写不敏感，两端去空格。 */
export function matchesSearch(row: LibraryRow, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  return String(row.title ?? '').toLowerCase().includes(q)
}

/**
 * 左栏选中 + 搜索框 ⇒ 右栏要显示哪些行。
 * 排序按 `updatedAt` 降序（与主进程 `listArtifactMetaAll` 同一条规则；本地补丁之后
 * 顺序可能变，所以这里统一再排一次，两处的口径不许分叉）。
 */
export function filterRows(
  rows: readonly LibraryRow[],
  filter: LibraryFilterId,
  query: string,
  /** issue #233: artifact ids whose BODY matched (host search index). Optional so
   *  the title-only path and its selfcheck keep working unchanged. */
  bodyIds?: ReadonlySet<string>,
): LibraryRow[] {
  const q = query.trim().toLowerCase()
  return rows
    .filter((r) => {
      if (!matchesFilter(r, filter)) return false
      if (!q) return true
      if (matchesSearch(r, query)) return true
      return bodyIds ? bodyIds.has(r.id) : false
    })
    .slice()
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

/** 一行能不能操作。`exists === false` ⇒ 已失效：整行禁用，只留 Delete（§4.2）。 */
export function rowIsOpenable(row: LibraryRow): boolean {
  return row.exists === true
}

/**
 * 格式 → 文案键。与 `activity/ActivityPage.tsx` 的 `FORMAT_LABEL` **同一张表**
 * （那边已经把 `ArtifactFormat` 全 12 个成员覆盖住了，新页不许另造一套标签）。
 * 未知/脏值落进 `file`，与那边的 fallback 一致。
 */
export const FORMAT_LABEL_KEYS: Record<string, string> = {
  document: 'activity.artifact.format.doc',
  word: 'activity.artifact.format.doc',
  doc: 'activity.artifact.format.doc',
  office: 'activity.artifact.format.doc',
  spreadsheet: 'activity.artifact.format.sheet',
  sheet: 'activity.artifact.format.sheet',
  deck: 'activity.artifact.format.deck',
  app: 'activity.artifact.format.app',
  image: 'activity.artifact.format.image',
  html: 'activity.artifact.format.html',
  pdf: 'activity.artifact.format.pdf',
  file: 'activity.artifact.format.file',
}
export const FORMAT_LABEL_FALLBACK_KEY = 'activity.artifact.format.file'

export function formatLabelKey(format: string): string {
  return Object.prototype.hasOwnProperty.call(FORMAT_LABEL_KEYS, format)
    ? FORMAT_LABEL_KEYS[format]
    : FORMAT_LABEL_FALLBACK_KEY
}

/** 状态 → 文案键（store 只有 draft / final；其余当草稿，同活动页）。 */
export const STATUS_LABEL_KEYS: Record<string, string> = {
  draft: 'activity.artifact.status.draft',
  final: 'activity.artifact.status.final',
}
export const STATUS_LABEL_FALLBACK_KEY = 'activity.artifact.status.draft'

export function statusLabelKey(status: string): string {
  return Object.prototype.hasOwnProperty.call(STATUS_LABEL_KEYS, status)
    ? STATUS_LABEL_KEYS[status]
    : STATUS_LABEL_FALLBACK_KEY
}

/**
 * 非法 locale 会让 `toLocaleDateString` 抛 RangeError（活动页同一件事踩过）——
 * 兜底回默认 locale，绝不把异常漏进渲染。
 */
export function formatLibraryDate(ts: number, locale: string, withTime = false): string {
  const code = typeof locale === 'string' ? locale : ''
  const d = new Date(Number.isFinite(ts) ? ts : 0)
  try {
    return withTime
      ? d.toLocaleString(code || undefined)
      : d.toLocaleDateString(code || undefined)
  } catch {
    return withTime ? d.toLocaleString() : d.toLocaleDateString()
  }
}

/**
 * 行的第二行文案（spec：`format · status · updatedAt`）。
 * 已失效的行把状态那一格换成「已失效」（活动页已有的那份文案，§4.2）。
 */
export interface RowLabels {
  formatKey: string
  statusKey: string
  /** 状态格是「已失效」而不是 draft/final。 */
  missing: boolean
}

export function rowLabelKeys(row: LibraryRow): RowLabels {
  const missing = !rowIsOpenable(row)
  return {
    formatKey: formatLabelKey(row.format),
    statusKey: missing ? 'activity.artifact.missing' : statusLabelKey(row.status),
    missing,
  }
}

/** 三个分隔符（· 与活动页信息流同一条）——纯排版，页面自己拼。 */
export const ROW_META_SEPARATOR = ' · '

// ── 删除的两条降级规则 ──────────────────────────────────────────────────────────

export interface DeleteConfirmPlan {
  /** 用哪条文案。 */
  key: 'library.deleteConfirm' | 'library.deleteConfirmKept'
  /** 文案里要念出来的名字：真文件名优先，没有真文件 ⇒ 标题。 */
  name: string
  /** true ⇒ 盘上真有个文件会跟着消失（用户必须知道的事）。 */
  removesFile: boolean
}

/**
 * 单行删除确认。spec 的原话：确认框必须**念出真正会被删掉的那个文件**；
 * 文件住在 `library/` 外面（projectPath 会话自己的文件夹）时，确认说的是
 * 「文件保留，行只是注销」（§4.4 —— 用户的文件夹永远不许被这个页面删掉）。
 *
 * `info` 是 `library:fileInfo` 的应答（可能为 null：没查到/主进程报错）。
 * 拿不到 info 时**保守**处理：按「只注销行、文件不确定」的文案说，绝不谎报「文件会被删」。
 */
export function deleteConfirmPlan(row: LibraryRow, info: LibraryFileInfo | null): DeleteConfirmPlan {
  const fileName = info && typeof info.fileName === 'string' && info.fileName ? info.fileName : ''
  const name = fileName || row.title
  if (info && info.fileKept) return { key: 'library.deleteConfirmKept', name, removesFile: false }
  if (info && fileName) return { key: 'library.deleteConfirm', name, removesFile: true }
  return { key: 'library.deleteConfirm', name, removesFile: false }
}

/** 批删确认：n 条一起，不逐条念名字（n=1 也走这条，页面自己决定用哪条）。 */
export const BATCH_DELETE_KEY = 'library.batchDeleteConfirm'

/**
 * 删除应答里「文件被保留」那部分（§L4：`fileKept:true` 要在返回里报出来，UI 得说出来）。
 * 纯函数，页面只负责把返回的键塞进 toast。
 */
export function fileKeptNotice(res: { fileKept?: boolean; fileKeptIds?: string[] } | null): boolean {
  if (!res) return false
  if (Array.isArray(res.fileKeptIds) && res.fileKeptIds.length > 0) return true
  return res.fileKept === true
}

/** 右键菜单的项（顺序与可用性都在表里；已失效的行只剩 Delete —— §4.2）。 */
export type RowMenuAction = 'modified' | 'rename' | 'download' | 'delete'
export interface RowMenuItem {
  action: RowMenuAction
  /** antd Menu 的 disabled 位。 */
  disabled: boolean
}

/**
 * `Modified <date>` 是一条**说明**，永远 disabled；
 * 已失效的行（exists=false）只能 Delete（§4.2）—— Rename / Download 直接**不出现**，
 * 不是置灰（活动页的同一口径：死行没什么可重命名的）。
 */
export function rowMenuItems(row: LibraryRow): RowMenuItem[] {
  if (!rowIsOpenable(row)) {
    return [
      { action: 'modified', disabled: true },
      { action: 'delete', disabled: false },
    ]
  }
  return [
    { action: 'modified', disabled: true },
    { action: 'rename', disabled: false },
    { action: 'download', disabled: false },
    { action: 'delete', disabled: false },
  ]
}

// ── 实时增量（spec：只经 `state/artifactEvents.ts` 那一个桥）──────────────────

/** 桥送过来的形状（`artifactEvents.ArtifactChangedPayload` 的保守子集，页面再校一次）。 */
export interface ArtifactEventLike {
  id?: string
  artifactId?: string
  sessionId?: string
  deleted?: boolean
  meta?: { title?: unknown; format?: unknown; status?: unknown; updatedAt?: unknown; sizeHint?: unknown } | null
}

/** `deleted: true` ⇒ 从列表里**移除**这一行（#157 的口径）。其它 ⇒ 就地补丁；认不出的 id 让调用方重拉。 */
export type ArtifactEventApply = { rows: LibraryRow[]; refetch: boolean }

export function applyArtifactEvent(
  rows: readonly LibraryRow[],
  payload: ArtifactEventLike | null | undefined,
): ArtifactEventApply {
  const p = payload ?? {}
  const id = typeof p.artifactId === 'string' && p.artifactId ? p.artifactId : typeof p.id === 'string' ? p.id : ''
  if (!id) return { rows: [...rows], refetch: false }
  if (p.deleted === true) {
    return { rows: rows.filter((r) => r.id !== id), refetch: false }
  }
  const idx = rows.findIndex((r) => r.id === id)
  if (idx === -1) return { rows: [...rows], refetch: true }
  const cur = rows[idx]
  const m = p.meta ?? undefined
  const next: LibraryRow = {
    ...cur,
    title: typeof m?.title === 'string' && m.title ? m.title : cur.title,
    format: typeof m?.format === 'string' && m.format ? m.format : cur.format,
    status: typeof m?.status === 'string' && m.status ? m.status : cur.status,
    updatedAt:
      typeof m?.updatedAt === 'number' && Number.isFinite(m.updatedAt) ? m.updatedAt : cur.updatedAt,
    sizeHint:
      typeof m?.sizeHint === 'number' && Number.isFinite(m.sizeHint) ? m.sizeHint : cur.sizeHint,
    // 推过来一条 meta 代名词就是「这份还在」：doc 被重新写出来（例如删后重建）不能始终停在禁用态。
    exists: true,
    sessionId: typeof p.sessionId === 'string' && p.sessionId ? p.sessionId : cur.sessionId,
  }
  const out = rows.slice()
  out[idx] = next
  return { rows: out, refetch: false }
}

/** `session:changed` 的保守形状（`main/sessionIpc.ts#broadcastSessionChanged`）。 */
export interface SessionEventLike {
  sessionId?: string
  deleted?: boolean
  title?: string
}

/**
 * 会话被删 ⇒ **行留下**，只是 `sessionTitle` 那个字段消失（§4.1：产物活得比会话久）；
 * 会话改名 ⇒ 跟着改标题。两种情况都**不动** `exists`（行的生死只看 doc 在不在盘上）。
 */
export function applySessionEvent(
  rows: readonly LibraryRow[],
  payload: SessionEventLike | null | undefined,
): LibraryRow[] {
  const p = payload ?? {}
  const sid = typeof p.sessionId === 'string' ? p.sessionId : ''
  if (!sid) return [...rows]
  return rows.map((r) => {
    if (r.sessionId !== sid) return r
    if (p.deleted === true) {
      const next: LibraryRow = { ...r }
      delete next.sessionTitle
      return next
    }
    const title = typeof p.title === 'string' && p.title ? p.title : ''
    if (!title) return r
    return { ...r, sessionTitle: title }
  })
}

// ── IPC 信封（与全仓一样的 `{ok,value|message}`）─────────────────────────────

export type Unwrapped<T> = { ok: true; value: T } | { ok: false; message: string }

/** `{ok:true,value:{items:[...]}}` / `{ok:true,value:[...]}` / 裸数组 三种形状都吃（同 QA-1026 §3）。 */
export function unwrapList(res: unknown): Unwrapped<LibraryRow[]> {
  const r = res as { ok?: boolean; value?: unknown; message?: unknown } | null
  if (Array.isArray(r)) return { ok: true, value: normalizeRows(r) }
  if (!r || typeof r !== 'object') return { ok: false, message: 'bad response' }
  if (r.ok !== true) return { ok: false, message: typeof r.message === 'string' ? r.message : 'failed' }
  const v = r.value as { items?: unknown } | unknown[] | null | undefined
  const list = Array.isArray(v)
    ? v
    : v && typeof v === 'object' && Array.isArray((v as { items: unknown }).items)
      ? (v as { items: unknown[] }).items
      : null
  if (list === null) return { ok: false, message: 'bad payload' }
  return { ok: true, value: normalizeRows(list) }
}

/** 其它三个通道：拿 `value`，形状不对就当失败。 */
export function unwrapValue<T>(res: unknown): Unwrapped<T> {
  const r = res as { ok?: boolean; value?: unknown; message?: unknown } | null
  if (!r || typeof r !== 'object') return { ok: false, message: 'bad response' }
  if (r.ok !== true) return { ok: false, message: typeof r.message === 'string' ? r.message : 'failed' }
  return { ok: true, value: r.value as T }
}

/**
 * 行级消毒：一行坏数据只弄坏它自己（整列表 throw 会让页面白屏）。
 * 认不出的行丢掉，但调用方自己数一下丢了几个（活动页的同一口径）。
 */
export function normalizeRows(list: readonly unknown[]): LibraryRow[] {
  const out: LibraryRow[] = []
  for (const raw of list) {
    const r = raw as Record<string, unknown> | null
    if (!r || typeof r !== 'object') continue
    const id = typeof r.id === 'string' ? r.id : ''
    if (!id) continue
    const n = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : d)
    const row: LibraryRow = {
      id,
      title: typeof r.title === 'string' ? r.title : '',
      format: typeof r.format === 'string' ? r.format : 'file',
      status: typeof r.status === 'string' ? r.status : 'draft',
      updatedAt: n(r.updatedAt, 0),
      sessionId: typeof r.sessionId === 'string' ? r.sessionId : '',
      exists: r.exists !== false,
      sizeHint: Math.max(0, Math.floor(n(r.sizeHint, 0))),
    }
    if (typeof r.sessionTitle === 'string' && r.sessionTitle) row.sessionTitle = r.sessionTitle
    if (typeof r.filePath === 'string' && r.filePath) row.filePath = r.filePath
    if (r.fileKept === true) row.fileKept = true
    out.push(row)
  }
  return out
}

/** 这一页用到的全部 i18n 键（`library.selfcheck.mjs` 的覆盖断言就是照着它数）。 */
export const LIBRARY_MESSAGE_KEYS: readonly string[] = [
  'nav.library',
  'library.search',
  'library.back',
  'library.group.artifacts',
  'library.group.media',
  'library.filter.all',
  'library.filter.documents',
  'library.filter.web',
  'library.filter.images',
  'library.filter.videos',
  'library.filter.podcasts',
  'library.empty',
  'library.select',
  'library.cancel',
  'library.delete',
  'library.download',
  'library.rename',
  'library.renameTitle',
  'library.modified',
  'library.deleteConfirm',
  'library.deleteConfirmKept',
  'library.batchDeleteConfirm',
  'library.createTemplate',
  'library.savedCount',
  'library.fileKept',
  'library.openFailed',
  'library.view.grid',
  'library.view.list',
  'library.actionFailed',
]
