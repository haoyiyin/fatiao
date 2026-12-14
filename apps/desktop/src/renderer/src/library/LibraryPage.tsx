/**
 * LibraryPage.tsx — issue #192 lane L4「资源库 / Library」页面本体。
 *
 * 形状（照用户给的参考图，**不是**表格）：两栏。
 *   左栏 ~200px、自己滚动：`Search` 输入框 → 组 `Artifacts`（All artifacts /
 *   Documents / Web artifacts）→ 组 `Media`（Images / Videos / Podcasts）。
 *   选中的那条是高亮 pill（`.ft-library-pill.active`）。**没有**底部那条 `System files`
 *   （#211 删掉了；`LIBRARY_SYSTEM_FILTER` 仍留在 `libraryRows.ts` 当内部筛选 id，
 *   `matchesFilter(row,'system')` 的语义不变，只是界面上不再有入口）。
 *   右栏：header（标题 = 当前筛选名、`Select` 开关、网格/列表切换、圆形纯图标 `+`）
 *   → 行区（默认网格，可切列表）→ 空态一行 `.ft-empty-line` 文字。
 *
 * 打开一行（#213）：本页**自己**挂内置编辑器 —— `openArtifactId` 一旦有值就把整个两栏
 * 主体换成「返回箭头 + 标题」的 chrome 加一个 `ArtifactEditorShell`，**不切会话、不切视图、
 * 不发 `ui/selectArtifact`**（chat 侧那套 tab 归 OutputPanel 管，这里只是同一份 shell 的第二个
 * 挂载点）。返回只清 `openArtifactId`，筛选/搜索/视图仍留在本组件里。
 *
 * 一行 = 格式图标 + 标题 + 第二行 `format · status · updatedAt`。
 * 右键菜单：`Modified <date>`（disabled 的说明项）/ `Rename` / `Download` / `Delete`。
 * `exists === false` 的行（doc 没了 / 会话没了）整行禁用，菜单只剩 Delete（§4.2）。
 *
 * `+`（spec 原文）：选中主 chat → 切 chat 视图 → 用与 `handleCreateSkill` **同一套
 * 三段 timeout** 把 `library.createTemplate` 填进 composer。这一段必须由 AppShell 做
 * （它持有 dispatch / setMainView），本页只调用传进来的 `onCreate` —— 页面上唯一还会
 * 离开本页的出口，所以它没有别的 prop。
 *
 * 实时更新（spec 硬规则）：
 *   · **只**经由 `state/artifactEvents.ts` 那一个桥订阅 —— 绝不给每一行挂
 *     `window.api.onArtifactChanged`（#162：84 个卡片各自订阅会打满 EventEmitter）；
 *   · `deleted: true` 当**移除**处理（#157）；
 *   · 另外订阅 `window.api.onSessionsChanged`：会话被删 ⇒ 行**留下**、只是
 *     `sessionTitle` 消失（§4.1 产物活得比会话久）。
 *
 * 空态/冷启动：只有一行 `.ft-empty-line` 文字，**没有** antd `Empty` 插画
 * （`flatSurfaces.selfcheck.mjs` 的 (b) 条把 `.ant-empty-image` 藏了）、**没有** spinner、
 * 也不往控制台打错。取数失败就一行 `library.actionFailed` 的文字，重试靠重新进页面。
 *
 * 所有文案走 `t(locale, key, vars)`；本文件里不写死中英文（§0 规则 8）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { App, Button, Checkbox, Dropdown, Input, Modal, Segmented, Tooltip, Typography } from 'antd'
import {
  AppstoreOutlined,
  ArrowLeftOutlined,
  CodeOutlined,
  DeleteOutlined,
  DownloadOutlined,
  FileExcelOutlined,
  FileOutlined,
  FilePptOutlined,
  FileTextOutlined,
  PictureOutlined,
  PlusOutlined,
  UnorderedListOutlined,
} from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import { unwrapSearchResult, clampSnippet } from '../search/searchModel'
import { subscribeArtifactChanged } from '../state/artifactEvents'
import ArtifactEditorShell from '../output/editors/ArtifactEditorShell'
import {
  applyArtifactEvent,
  applySessionEvent,
  BATCH_DELETE_KEY,
  deleteConfirmPlan,
  fileKeptNotice,
  filterLabelKey,
  filterRows,
  formatLibraryDate,
  LIBRARY_FILTER_GROUPS,
  matchesSearch,
  rowIsOpenable,
  rowLabelKeys,
  rowMenuItems,
  ROW_META_SEPARATOR,
  unwrapList,
  unwrapValue,
  type LibraryFileInfo,
  type LibraryFilterId,
  type LibraryRow,
} from './libraryRows'

const { Text } = Typography

export type LibraryView = 'grid' | 'list'

interface LibraryPageProps {
  /** `+`：AppShell 负责 select 主 chat + 切 chat + 三段 timeout 填 composer。 */
  onCreate: () => void
  /** issue #233：全局搜索点中一条产物结果时，用同一个查询预填本页搜索框。 */
  seedQuery?: string
  /** 预填被消费后通知宿主清空，使「同一条查询再点一次」仍能生效（prop 值变）。 */
  onSeedConsumed?: () => void
}

/** 格式 → 图标。与 `libraryRows.formatLabelKey` 同一张覆盖表，只是这里是图形。 */
function FormatIcon({ format }: { format: string }): JSX.Element {
  const style = { fontSize: 18 }
  switch (format) {
    case 'spreadsheet':
    case 'sheet':
      return <FileExcelOutlined style={style} />
    case 'deck':
      return <FilePptOutlined style={style} />
    case 'image':
      return <PictureOutlined style={style} />
    case 'html':
      return <CodeOutlined style={style} />
    case 'app':
      return <AppstoreOutlined style={style} />
    case 'file':
      return <FileOutlined style={style} />
    default:
      return <FileTextOutlined style={style} />
  }
}

export default function LibraryPage({ onCreate, seedQuery, onSeedConsumed }: LibraryPageProps): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings
  const { message, modal } = App.useApp()

  const [rows, setRows] = useState<LibraryRow[]>([])
  const [filter, setFilter] = useState<LibraryFilterId>('all')
  const [query, setQuery] = useState('')
  // issue #233：正文命中集合（宿主检索索引），标题匹配之外再放行这些产物。
  const [bodyIds, setBodyIds] = useState<ReadonlySet<string>>(() => new Set())
  const [bodySnippets, setBodySnippets] = useState<ReadonlyMap<string, string>>(() => new Map())
  const [view, setView] = useState<LibraryView>('grid')
  const [selectMode, setSelectMode] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const [error, setError] = useState<string>('')
  const [renameTarget, setRenameTarget] = useState<LibraryRow | null>(null)
  const [renameText, setRenameText] = useState('')
  const [busy, setBusy] = useState(false)
  /** 正在编辑的那一份（null ⇒ 两栏列表）。 */
  const [openArtifactId, setOpenArtifactId] = useState<string | null>(null)
  const rowsRef = useRef<LibraryRow[]>([])
  rowsRef.current = rows
  const openArtifactIdRef = useRef<string | null>(null)
  openArtifactIdRef.current = openArtifactId

  // issue #233：全局搜索的产物结果带查询进来；同一个查询只预填一次（prop 变化才动）。
  useEffect(() => {
    if (!seedQuery) return
    setFilter('all')
    setQuery(seedQuery)
    setOpenArtifactId(null)
    setOpenOwner(null)
    onSeedConsumed?.()
  }, [seedQuery, onSeedConsumed])
  /** 打开那一行本身：`sessionId` 是它的 owner，`format` 决定 `editable`（`format !== 'file'`）。 */
  const [openOwner, setOpenOwner] = useState<LibraryRow | null>(null)
  /** 卸载后不 setState（页面被切走时 IPC 可能还在飞）。 */
  const aliveRef = useRef(true)

  const load = useCallback(() => {
    void window.api
      .libraryList()
      .then((res) => {
        if (!aliveRef.current) return
        const r = unwrapList(res)
        if (!r.ok) {
          setError(r.message)
          return
        }
        setError('')
        setRows(r.value)
      })
      .catch((err: unknown) => {
        if (!aliveRef.current) return
        setError(err instanceof Error ? err.message : String(err))
      })
  }, [])

  useEffect(() => {
    aliveRef.current = true
    load()
    return () => {
      aliveRef.current = false
    }
  }, [load])

  // issue #233 §4：正文搜索走宿主索引（永不逐行读 body）。查询变化后防抖一次；
  // 空查询立即清空，标题匹配的路径完全不变。
  useEffect(() => {
    const q = query.trim()
    if (!q) {
      setBodyIds(new Set())
      setBodySnippets(new Map())
      return
    }
    let alive = true
    const timer = window.setTimeout(() => {
      void window.api
        .searchQuery({ query: q, kinds: ['artifact'] })
        .then((res) => {
          if (!alive) return
          const r = unwrapSearchResult(res)
          if (!r.ok) return
          const ids = new Set<string>()
          const snippets = new Map<string, string>()
          for (const h of r.value.items) {
            if (h.kind !== 'artifact') continue
            ids.add(h.artifactId)
            if (h.snippet) snippets.set(h.artifactId, h.snippet)
          }
          setBodyIds(ids)
          setBodySnippets(snippets)
        })
        .catch(() => {
          /* 正文搜索是增强：失败时不改标题匹配行为 */
        })
    }, 180)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [query])

  // 实时：**一个** artifact 桥（绝不逐行订阅）+ 一个会话桥（§4.1）。
  useEffect(() => {
    const offArtifacts = subscribeArtifactChanged((payload) => {
      // No side effects inside the setRows updater (load() here would double-fire
      // under StrictMode/updaters): compute refetch + open-clearing outside it.
      const p = (payload ?? {}) as { artifactId?: string; id?: string; deleted?: boolean }
      const changedId = p.artifactId ?? p.id
      setRows((cur) => applyArtifactEvent(cur, payload).rows)
      const next = applyArtifactEvent(rowsRef.current, payload)
      if (next.refetch) load()
      if (p.deleted === true && changedId && changedId === openArtifactIdRef.current) {
        setOpenArtifactId(null)
        setOpenOwner(null)
      }
    })
    const offSessions = window.api.onSessionsChanged((payload: unknown) => {
      setRows((cur) => applySessionEvent(cur, (payload ?? {}) as { sessionId?: string; deleted?: boolean; title?: string }))
    })
    return () => {
      offArtifacts()
      offSessions()
    }
  }, [load])

  const visible = useMemo(() => filterRows(rows, filter, query, bodyIds), [rows, filter, query, bodyIds])
  const visibleIds = useMemo(() => visible.map((r) => r.id), [visible])
  const selectedVisible = useMemo(
    () => selected.filter((id) => visibleIds.includes(id)),
    [selected, visibleIds],
  )

  const toggleSelected = useCallback((id: string) => {
    setSelected((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]))
  }, [])

  const exitSelect = useCallback(() => {
    setSelectMode(false)
    setSelected([])
  }, [])

  const onRowClick = useCallback(
    (row: LibraryRow) => {
      if (selectMode) {
        toggleSelected(row.id)
        return
      }
      if (!rowIsOpenable(row)) return
      setOpenOwner(row)
      setOpenArtifactId(row.id)
    },
    [selectMode, toggleSelected],
  )

  // ── 删除（单条：确认框必须念出真正会被删掉的那个文件）─────────────────────────
  const doDelete = useCallback(
    (ids: string[]) => {
      if (ids.length === 0) return
      setBusy(true)
      void window.api
        .libraryDelete({ ids })
        .then((res) => {
          const r = unwrapValue<{ deleted: number; failed: { id: string; message: string }[]; fileKept?: boolean; fileKeptIds?: string[] }>(res)
          if (!r.ok) {
            message.error(t(locale, 'library.actionFailed', { message: r.message }))
            return
          }
          const gone = ids.filter((id) => !r.value.failed.some((f) => f.id === id))
          setRows((cur) => cur.filter((row) => !gone.includes(row.id)))
          setSelected((cur) => cur.filter((id) => !gone.includes(id)))
          if (openArtifactIdRef.current && gone.includes(openArtifactIdRef.current)) {
            setOpenArtifactId(null)
            setOpenOwner(null)
          }
          if (fileKeptNotice(r.value)) message.info(t(locale, 'library.fileKept'))
        })
        .catch((err: unknown) => {
          message.error(
            t(locale, 'library.actionFailed', { message: err instanceof Error ? err.message : String(err) }),
          )
        })
        .finally(() => {
          if (aliveRef.current) setBusy(false)
        })
    },
    [locale, message],
  )

  const askDelete = useCallback(
    (row: LibraryRow) => {
      // 先问主进程「这一行拥有的真文件叫什么、在不在 library/ 里」——确认框必须说真话。
      void window.api
        .libraryFileInfo({ id: row.id })
        .then((res) => {
          const r = unwrapValue<LibraryFileInfo>(res)
          const plan = deleteConfirmPlan(row, r.ok ? r.value : null)
          modal.confirm({
            title: t(locale, 'library.delete'),
            content: t(locale, plan.key, { name: plan.name }),
            okText: t(locale, 'library.delete'),
            cancelText: t(locale, 'library.cancel'),
            okButtonProps: { danger: true },
            onOk: () => doDelete([row.id]),
          })
        })
        .catch(() => {
          const plan = deleteConfirmPlan(row, null)
          modal.confirm({
            title: t(locale, 'library.delete'),
            content: t(locale, plan.key, { name: plan.name }),
            okText: t(locale, 'library.delete'),
            cancelText: t(locale, 'library.cancel'),
            okButtonProps: { danger: true },
            onOk: () => doDelete([row.id]),
          })
        })
    },
    [doDelete, locale, modal],
  )

  const askBatchDelete = useCallback(() => {
    const ids = selectedVisible.slice()
    if (ids.length === 0) return
    modal.confirm({
      title: t(locale, 'library.delete'),
      content: t(locale, BATCH_DELETE_KEY, { n: ids.length }),
      okText: t(locale, 'library.delete'),
      cancelText: t(locale, 'library.cancel'),
      okButtonProps: { danger: true },
      onOk: () => doDelete(ids),
    })
  }, [doDelete, locale, modal, selectedVisible])

  // ── 下载（批量：一次目录选择器，主进程逐个写进去）────────────────────────────
  const doDownload = useCallback(
    (ids: string[]) => {
      if (ids.length === 0) return
      setBusy(true)
      void window.api
        .libraryDownload({ ids })
        .then((res) => {
          const r = unwrapValue<{ saved: number; failed: { id: string; message: string }[]; canceled?: true }>(res)
          if (!r.ok) {
            message.error(t(locale, 'library.actionFailed', { message: r.message }))
            return
          }
          if (r.value.canceled) return
          if (r.value.saved > 0) message.success(t(locale, 'library.savedCount', { n: r.value.saved }))
          if (r.value.failed.length > 0) {
            message.error(
              t(locale, 'library.actionFailed', { message: r.value.failed[0]?.message ?? '' }),
            )
          }
        })
        .catch((err: unknown) => {
          message.error(
            t(locale, 'library.actionFailed', { message: err instanceof Error ? err.message : String(err) }),
          )
        })
        .finally(() => {
          if (aliveRef.current) setBusy(false)
        })
    },
    [locale, message],
  )

  // ── 重命名（行内 modal；主进程会把 library/ 里的真文件一起改名）────────────────
  const openRename = useCallback((row: LibraryRow) => {
    setRenameTarget(row)
    setRenameText(row.title)
  }, [])

  const submitRename = useCallback(() => {
    const row = renameTarget
    const title = renameText.trim()
    if (!row) return
    if (!title || title === row.title) {
      setRenameTarget(null)
      return
    }
    setBusy(true)
    void window.api
      .libraryRename({ id: row.id, title })
      .then((res) => {
        const r = unwrapValue<{ row: LibraryRow; fileRenamed: boolean; fileKept: boolean }>(res)
        if (!r.ok) {
          message.error(t(locale, 'library.actionFailed', { message: r.message }))
          return
        }
        const next = r.value.row
        setRows((cur) => cur.map((x) => (x.id === next.id ? { ...x, ...next } : x)))
        setRenameTarget(null)
      })
      .catch((err: unknown) => {
        message.error(
          t(locale, 'library.actionFailed', { message: err instanceof Error ? err.message : String(err) }),
        )
      })
      .finally(() => {
        if (aliveRef.current) setBusy(false)
      })
  }, [locale, message, renameTarget, renameText])

  const metaLine = useCallback(
    (row: LibraryRow) => {
      const labels = rowLabelKeys(row)
      const date = formatLibraryDate(row.updatedAt, locale)
      return [t(locale, labels.formatKey), t(locale, labels.statusKey), date].join(ROW_META_SEPARATOR)
    },
    [locale],
  )

  const menuFor = useCallback(
    (row: LibraryRow) => ({
      items: rowMenuItems(row).map((item) => {
        if (item.action === 'modified') {
          return {
            key: 'modified',
            disabled: true,
            label: t(locale, 'library.modified', { date: formatLibraryDate(row.updatedAt, locale) }),
          }
        }
        const label =
          item.action === 'rename'
            ? t(locale, 'library.rename')
            : item.action === 'download'
              ? t(locale, 'library.download')
              : t(locale, 'library.delete')
        return { key: item.action, disabled: item.disabled, label, danger: item.action === 'delete' }
      }),
      onClick: ({ key }: { key: string }) => {
        if (key === 'rename') openRename(row)
        else if (key === 'download') doDownload([row.id])
        else if (key === 'delete') askDelete(row)
      },
    }),
    [askDelete, doDownload, locale, openRename],
  )

  const titleText = t(locale, filterLabelKey(filter))

  // 左栏（筛选菜单）在「列表」和「打开一份」两种状态下都在：打开文件时编辑器只占右栏，
  // 左栏保持可点，用户不必先返回再挑下一篇。所以把它提成一段共用 JSX。
  const libraryRail = (
    <div className="ft-library-rail">
      <Input
        allowClear
        size="small"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value)
          // Typing a search while an artifact is open must reveal filtered results.
          if (openArtifactId !== null) {
            setOpenArtifactId(null)
            setOpenOwner(null)
          }
        }}
        placeholder={t(locale, 'library.search')}
        aria-label={t(locale, 'library.search')}
        className="ft-library-search"
      />
      {LIBRARY_FILTER_GROUPS.map((group) => (
        <div key={group.titleKey} className="ft-library-group">
          <Text type="secondary" className="ft-library-group-title">
            {t(locale, group.titleKey)}
          </Text>
          {group.filters.map((f) => (
            <button
              key={f.id}
              type="button"
              className={`ft-library-pill${filter === f.id ? ' active' : ''}`}
              aria-pressed={filter === f.id}
              onClick={() => {
                setFilter(f.id)
                // 点筛选 = 「我要看这一类」，所以从打开态回到列表；否则这一下在编辑器后面
                // 看起来毫无反应。
                setOpenArtifactId(null)
                setOpenOwner(null)
              }}
            >
              {t(locale, f.labelKey)}
            </button>
          ))}
        </div>
      ))}
    </div>
  )

  // ── 打开的那一份：左栏保留，#213 的两栏主体只把**右栏**换成「返回 + 标题」+ 内置编辑器 ──
  if (openArtifactId !== null) {
    return (
      <div className="ft-library">
        {libraryRail}
        <div className="ft-library-main">
          <div className="ft-library-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              <Button
                type="text"
                size="small"
                title={t(locale, 'library.back')}
                aria-label={t(locale, 'library.back')}
                icon={<ArrowLeftOutlined />}
                onClick={() => {
                  setOpenArtifactId(null)
                  setOpenOwner(null)
                }}
              />
              <Text className="ft-library-title" dir="auto">
                {openOwner?.title ?? openArtifactId}
              </Text>
            </div>
          </div>
          <ArtifactEditorShell
            key={openArtifactId}
            artifactId={openArtifactId}
            sessionId={openOwner?.sessionId}
            editable={openOwner !== null && openOwner.format !== 'file'}
          />
        </div>
      </div>
    )
  }

  return (
    <div className="ft-library">
      {/* ── 左栏：搜索 + 两组筛选 ── */}
      {libraryRail}

      {/* ── 右栏 ── */}
      <div className="ft-library-main">
        <div className="ft-library-header">
          <Text className="ft-library-title">{titleText}</Text>
          <div className="ft-library-header-actions">
            {selectMode ? (
              <>
                <Button size="small" danger disabled={busy || selectedVisible.length === 0} onClick={askBatchDelete}>
                  {t(locale, 'library.delete')} ({selectedVisible.length})
                </Button>
                <Button
                  size="small"
                  disabled={busy || selectedVisible.length === 0}
                  onClick={() => doDownload(selectedVisible)}
                >
                  {t(locale, 'library.download')} ({selectedVisible.length})
                </Button>
                <Button size="small" type="text" onClick={exitSelect}>
                  {t(locale, 'library.cancel')}
                </Button>
              </>
            ) : (
              <Button size="small" type="text" onClick={() => setSelectMode(true)}>
                {t(locale, 'library.select')}
              </Button>
            )}
            <Segmented
              size="small"
              value={view}
              onChange={(v) => setView(v as LibraryView)}
              options={[
                {
                  value: 'grid',
                  title: t(locale, 'library.view.grid'),
                  icon: <AppstoreOutlined aria-label={t(locale, 'library.view.grid')} />,
                },
                {
                  value: 'list',
                  title: t(locale, 'library.view.list'),
                  icon: <UnorderedListOutlined aria-label={t(locale, 'library.view.list')} />,
                },
              ]}
            />
            <Tooltip title={t(locale, 'library.createTemplate')}>
              <button
                type="button"
                className="ft-library-add"
                aria-label={t(locale, 'library.createTemplate')}
                onClick={onCreate}
              >
                <PlusOutlined />
              </button>
            </Tooltip>
          </div>
        </div>

        {error ? (
          <div className="ft-empty-line">{t(locale, 'library.openFailed', { message: error })}</div>
        ) : visible.length === 0 ? (
          <div className="ft-empty-line">{t(locale, 'library.empty')}</div>
        ) : (
          <div className={view === 'grid' ? 'ft-library-grid' : 'ft-library-list'} role="list">
            {visible.map((row) => {
              const openable = rowIsOpenable(row)
              return (
                <Dropdown key={row.id} trigger={['contextMenu']} menu={menuFor(row)}>
                  <div
                    role="listitem"
                    className={`ft-library-row${openable ? '' : ' missing'}${selected.includes(row.id) ? ' selected' : ''}`}
                    tabIndex={openable || selectMode ? 0 : -1}
                    onClick={() => onRowClick(row)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        onRowClick(row)
                      }
                    }}
                  >
                    {selectMode ? (
                      <Checkbox
                        checked={selected.includes(row.id)}
                        onClick={(e) => e.stopPropagation()}
                        onChange={() => toggleSelected(row.id)}
                        aria-label={row.title}
                      />
                    ) : null}
                    <span className="ft-library-row-icon" aria-hidden>
                      <FormatIcon format={row.format} />
                    </span>
                    <span className="ft-library-row-text">
                      <span className="ft-library-row-title" dir="auto">
                        {row.title}
                      </span>
                      <span className="ft-library-row-meta" dir="auto">
                        {metaLine(row)}
                      </span>
                      {/* issue #233：正文命中（标题没命中）时把宿主给的片段显出来。 */}
                      {bodySnippets.get(row.id) && !matchesSearch(row, query) ? (
                        <span className="ft-library-row-snippet" dir="auto">
                          {clampSnippet(bodySnippets.get(row.id))}
                        </span>
                      ) : null}
                    </span>
                  </div>
                </Dropdown>
              )
            })}
          </div>
        )}
      </div>

      {/* 重命名：行内 modal（不是 prompt()，Electron 里 window.prompt 不可用） */}
      <Modal
        open={renameTarget !== null}
        title={t(locale, 'library.renameTitle')}
        okText={t(locale, 'library.rename')}
        cancelText={t(locale, 'library.cancel')}
        confirmLoading={busy}
        onOk={submitRename}
        onCancel={() => setRenameTarget(null)}
        destroyOnClose
      >
        <Input
          autoFocus
          value={renameText}
          maxLength={200}
          onChange={(e) => setRenameText(e.target.value)}
          onPressEnter={submitRename}
          aria-label={t(locale, 'library.renameTitle')}
        />
      </Modal>
    </div>
  )
}
