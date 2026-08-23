import { useCallback, useEffect, useRef, useState } from 'react'
import { App, Button, Dropdown, Input, Spin } from 'antd'
import { useSettings } from '../../state/SettingsContext'
import { t } from '../../i18n/i18n'

interface PptxPanelProps {
  id: string
}

interface DocNode {
  path?: string
  type?: string
  text?: string
  format?: { x?: string; y?: string; w?: string; h?: string; fill?: string }
  children?: DocNode[]
}

/** office:read 信封：value.node 即 CLI data（{ matches, results }）。 */
interface OfficeReadResult {
  ok?: boolean
  value?: { node?: unknown }
  message?: string
}

interface OfficeBatchResult {
  ok?: boolean
  value?: { summary?: { succeeded?: number; failed?: number } }
  message?: string
}

interface ScreenshotResult {
  ok?: boolean
  value?: { dataUrl?: string }
  message?: string
}

interface Slide {
  page: number
  path: string
}

interface ShapeInfo {
  path: string
  text: string
  x: string
  y: string
  w: string
  h: string
  fill: string
}

const SLIDE_RE = /^\/slide\[(\d+)\]$/
const MAX_SLIDES = 50
const PARALLEL_THUMBS = 8
const SHAPE_FIELDS = ['text', 'x', 'y', 'w', 'h', 'fill'] as const
type ShapeForm = Record<(typeof SHAPE_FIELDS)[number], string>

/**
 * office:read 信封 value.node（CLI data）→ results[0].children 中 type==='slide' 且 path=/slide[N]。
 * 例：发条-自我介绍.pptx 8 页，path /slide[1]…/slide[8]。
 */
function parseSlides(node: unknown): Slide[] {
  const root = (node as { results?: DocNode[] } | undefined)?.results?.[0]
  const slides: Slide[] = []
  for (const child of root?.children ?? []) {
    if (child.type !== 'slide') continue
    const m = SLIDE_RE.exec(child.path ?? '')
    if (m) slides.push({ page: Number(m[1]), path: child.path ?? '' })
  }
  slides.sort((a, b) => a.page - b.page)
  return slides
}

/** /slide[N] --depth 2 → results[0].children 中 type==='shape' 且带 path。 */
function parseShapes(node: unknown): ShapeInfo[] {
  const root = (node as { results?: DocNode[] } | undefined)?.results?.[0]
  const out: ShapeInfo[] = []
  for (const child of root?.children ?? []) {
    if (child.type !== 'shape' || !child.path) continue
    const f = child.format
    out.push({
      path: child.path,
      text: child.text ?? '',
      x: f?.x ?? '',
      y: f?.y ?? '',
      w: f?.w ?? '',
      h: f?.h ?? '',
      fill: f?.fill ?? '',
    })
  }
  return out
}

/**
 * PPTX 缩略图导轨 + 点击切换 + 右键增删/复制 + 全文档查找替换 + 形状结构化检查器。
 */
export function PptxPanel({ id }: PptxPanelProps): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings
  const { message, modal } = App.useApp()

  const [find, setFind] = useState('')
  const [replace, setReplace] = useState('')
  const [saving, setSaving] = useState(false)

  const [slides, setSlides] = useState<Slide[]>([])
  const [totalSlides, setTotalSlides] = useState(0)
  const [selectedPage, setSelectedPage] = useState(1)
  const [thumbs, setThumbs] = useState<Record<number, string>>({})
  const [listLoading, setListLoading] = useState(true)
  const [listError, setListError] = useState<string | null>(null)

  const [shapes, setShapes] = useState<ShapeInfo[]>([])
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [form, setForm] = useState<ShapeForm>({ text: '', x: '', y: '', w: '', h: '', fill: '' })

  /** 每次重载幻灯片列表 +1，过期缩略图写入被丢弃。 */
  const thumbsGen = useRef(0)
  /** 每次形状加载 +1，过期页面的形状响应被丢弃。 */
  const shapesGen = useRef(0)

  const fetchThumb = useCallback(
    async (page: number) => {
      const gen = thumbsGen.current
      try {
        const res = (await window.api.officeScreenshot({ id, page })) as ScreenshotResult
        const dataUrl = res?.value?.dataUrl
        if (res?.ok && dataUrl) {
          setThumbs((prev) => (gen === thumbsGen.current ? { ...prev, [page]: dataUrl } : prev))
        }
      } catch {
        // 缩略图失败 → 保留页码占位，不抛错
      }
    },
    [id]
  )

  const loadSlides = useCallback(async () => {
    setListLoading(true)
    setListError(null)
    try {
      const res = (await window.api.officeRead({ id, path: '/', depth: 2 })) as OfficeReadResult
      if (!res?.ok) {
        const msg = res?.message || (locale === 'zh' ? '读取幻灯片失败。' : 'Failed to read slides.')
        setListError(msg)
        setSlides([])
        setTotalSlides(0)
        setThumbs({})
        message.error(msg)
        return
      }
      const list = parseSlides(res.value?.node)
      const shown = list.slice(0, MAX_SLIDES)
      thumbsGen.current += 1
      setThumbs({})
      setSlides(shown)
      setTotalSlides(list.length)
      setSelectedPage((prev) => Math.min(prev, Math.max(1, list.length)))
      if (shown.length === 0) return
      const n = Math.min(PARALLEL_THUMBS, shown.length)
      await Promise.all(shown.slice(0, n).map((s) => fetchThumb(s.page)))
      void (async () => {
        for (let i = n; i < shown.length; i++) {
          await fetchThumb(shown[i].page)
        }
      })()
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      setListError(msg)
      setSlides([])
      message.error(msg)
    } finally {
      setListLoading(false)
    }
  }, [id, fetchThumb, message, locale])

  useEffect(() => {
    void loadSlides()
  }, [loadSlides])

  const loadShapes = useCallback(
    async (page: number) => {
      const gen = ++shapesGen.current
      try {
        const res = (await window.api.officeRead({ id, path: `/slide[${page}]`, depth: 2 })) as OfficeReadResult
        if (gen !== shapesGen.current) return
        const list = parseShapes(res?.value?.node)
        setShapes(list)
        setSelectedPath((prev) => (prev && list.some((s) => s.path === prev) ? prev : (list[0]?.path ?? null)))
      } catch {
        // 形状加载失败 → 检查器显示空列表，不 toast 刷屏
        if (gen === shapesGen.current) setShapes([])
      }
    },
    [id]
  )

  useEffect(() => {
    if (slides.length > 0) void loadShapes(selectedPage)
  }, [selectedPage, slides.length, loadShapes])

  // 选中形状或基线变化 → 表单重置为基线
  const selected = shapes.find((s) => s.path === selectedPath) ?? null
  useEffect(() => {
    setForm(
      selected
        ? { text: selected.text, x: selected.x, y: selected.y, w: selected.w, h: selected.h, fill: selected.fill }
        : { text: '', x: '', y: '', w: '', h: '', fill: '' }
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedPath, shapes])

  const dirty = !!selected && SHAPE_FIELDS.some((k) => form[k] !== selected[k])

  const saveShape = useCallback(async () => {
    if (!selected || saving) return
    const props: Partial<ShapeForm> = {}
    for (const k of SHAPE_FIELDS) {
      if (form[k] !== selected[k]) props[k] = form[k]
    }
    if (Object.keys(props).length === 0) return
    setSaving(true)
    try {
      const res = (await window.api.officeBatch({
        id,
        commands: [{ op: 'set', path: selected.path, props }],
      })) as OfficeBatchResult
      if (res?.ok) {
        message.success(locale === 'zh' ? '形状已更新。' : 'Shape updated.')
        await loadSlides()
        await loadShapes(selectedPage)
      } else {
        message.error(res?.message || (locale === 'zh' ? '保存失败。' : 'Save failed.'))
      }
    } catch (e) {
      message.error(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }, [selected, saving, form, locale, message, loadSlides, loadShapes, selectedPage])

  const runBatch = useCallback(
    async (commands: { op: 'add' | 'remove'; parent?: string; type?: string; from?: string; path?: string }[]) => {
      if (saving) return
      setSaving(true)
      try {
        const res = (await window.api.officeBatch({ id, commands })) as OfficeBatchResult
        if (res?.ok) {
          message.success(locale === 'zh' ? '幻灯片已更新。' : 'Slides updated.')
          await loadSlides()
        } else {
          message.error(res?.message || (locale === 'zh' ? '操作失败。' : 'Operation failed.'))
        }
      } catch (e) {
        message.error(e instanceof Error ? e.message : String(e))
      } finally {
        setSaving(false)
      }
    },
    [id, saving, locale, message, loadSlides]
  )

  const handleMenu = useCallback(
    (key: string, page: number) => {
      if (key === 'add') {
        void runBatch([{ op: 'add', parent: '/', type: 'slide' }])
      } else if (key === 'duplicate') {
        void runBatch([{ op: 'add', parent: '/', type: 'slide', from: `/slide[${page}]` }])
      } else if (key === 'delete') {
        modal.confirm({
          title: locale === 'zh' ? '删除幻灯片' : 'Delete slide',
          content: locale === 'zh' ? `确定删除第 ${page} 页幻灯片？` : `Delete slide ${page}?`,
          okText: locale === 'zh' ? '删除' : 'Delete',
          cancelText: locale === 'zh' ? '取消' : 'Cancel',
          okButtonProps: { danger: true },
          centered: true,
          onOk: () => runBatch([{ op: 'remove', path: `/slide[${page}]` }]),
        })
      }
    },
    [locale, modal, runBatch]
  )

  const handleReplace = useCallback(async () => {
    const f = find.trim()
    if (!f || saving) return
    setSaving(true)
    try {
      const res = (await window.api.officeBatch({
        id,
        commands: [{ op: 'set', path: '/', props: { find: f, replace } }],
      })) as OfficeBatchResult
      if (res?.ok) {
        message.success(t(locale, 'output.pptx.replaceSuccess'))
        await loadSlides()
      } else {
        message.error(res?.message || t(locale, 'output.pptx.replaceFail'))
      }
    } catch (e) {
      message.error(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }, [id, find, replace, saving, locale, message, loadSlides])

  const thumbItems = (page: number) => [
    { key: 'add', label: locale === 'zh' ? '新建幻灯片' : 'New slide' },
    { key: 'duplicate', label: locale === 'zh' ? '复制幻灯片' : 'Duplicate slide' },
    { key: 'delete', label: locale === 'zh' ? '删除幻灯片' : 'Delete slide', disabled: slides.length <= 1 },
  ]

  return (
    <div className="ft-office-pptx">
      <div className="ft-office-pptx-body">
        <div className="ft-office-pptx-rail">
          {listLoading && slides.length === 0 ? (
            <div style={{ textAlign: 'center', paddingTop: 24 }}>
              <Spin size="small" />
            </div>
          ) : listError && slides.length === 0 ? (
            <div style={{ padding: 8, fontSize: 12, color: '#ff4d4f' }}>{listError}</div>
          ) : slides.length === 0 ? (
            <div style={{ padding: 8, fontSize: 12, color: '#999' }}>
              {locale === 'zh' ? '暂无幻灯片' : 'No slides'}
            </div>
          ) : (
            slides.map((s) => (
              <Dropdown
                key={s.path}
                trigger={['contextMenu']}
                disabled={saving}
                menu={{ items: thumbItems(s.page), onClick: ({ key }) => handleMenu(key, s.page) }}
              >
                <div
                  className={`ft-office-pptx-thumb${s.page === selectedPage ? ' is-active' : ''}`}
                  onClick={() => setSelectedPage(s.page)}
                >
                  {thumbs[s.page] ? (
                    <img src={thumbs[s.page]} alt={`slide ${s.page}`} />
                  ) : (
                    <span style={{ display: 'block', padding: '16px 0', textAlign: 'center', fontSize: 12, color: '#999' }}>
                      {s.page}
                    </span>
                  )}
                </div>
              </Dropdown>
            ))
          )}
          {totalSlides > MAX_SLIDES && (
            <div style={{ textAlign: 'center', fontSize: 12, color: '#999', paddingBottom: 8 }}>
              +{totalSlides - MAX_SLIDES}
            </div>
          )}
        </div>

        <div className="ft-office-pptx-stage-wrap">
          <div className="ft-office-pptx-stage">
            {listError && slides.length === 0 ? (
              <div style={{ fontSize: 12, color: '#ff4d4f' }}>{listError}</div>
            ) : slides.length === 0 && !listLoading ? (
              <div style={{ fontSize: 12, color: '#999' }}>
                {locale === 'zh' ? '暂无幻灯片' : 'No slides'}
              </div>
            ) : thumbs[selectedPage] ? (
              <img src={thumbs[selectedPage]} alt={`slide ${selectedPage}`} />
            ) : (
              <Spin />
            )}
          </div>
        </div>

        <div className="ft-office-pptx-inspector">
          {shapes.length === 0 ? (
            <div style={{ fontSize: 12, color: '#999' }}>{locale === 'zh' ? '无形状' : 'No shapes'}</div>
          ) : (
            shapes.map((s) => (
              <div
                key={s.path}
                className={`ft-office-pptx-shape${s.path === selectedPath ? ' is-active' : ''}`}
                onClick={() => setSelectedPath(s.path)}
                title={s.path}
              >
                {s.text || s.path}
              </div>
            ))
          )}
          {selected && (
            <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
              {SHAPE_FIELDS.map((k) => (
                <div key={k}>
                  <div style={{ fontSize: 11, color: '#666' }}>{k}</div>
                  <Input
                    size="small"
                    value={form[k]}
                    onChange={(e) => setForm((f) => ({ ...f, [k]: e.target.value }))}
                    disabled={saving}
                  />
                </div>
              ))}
              <Button size="small" type="primary" loading={saving} disabled={!dirty} onClick={saveShape}>
                {locale === 'zh' ? '保存' : 'Save'}
              </Button>
            </div>
          )}
        </div>
      </div>

      <div className="ft-office-pptx-replace">
        <Input
          size="small"
          placeholder={t(locale, 'output.pptx.findPlaceholder')}
          value={find}
          onChange={(e) => setFind(e.target.value)}
          onPressEnter={handleReplace}
          disabled={saving}
        />
        <Input
          size="small"
          placeholder={t(locale, 'output.pptx.replacePlaceholder')}
          value={replace}
          onChange={(e) => setReplace(e.target.value)}
          onPressEnter={handleReplace}
          disabled={saving}
        />
        <Button type="primary" size="small" loading={saving} disabled={!find.trim()} onClick={handleReplace}>
          {t(locale, 'output.pptx.replaceBtn')}
        </Button>
      </div>
    </div>
  )
}

export default PptxPanel
