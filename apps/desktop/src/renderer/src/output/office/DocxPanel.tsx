import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert, App, Button, Empty, Input, List, Spin, Typography } from 'antd'
import { DeleteOutlined, PlusOutlined, SaveOutlined } from '@ant-design/icons'
import { useSettings } from '../../state/SettingsContext'
import { OfficePreview } from './OfficePreview'

const { Text } = Typography

interface DocxPanelProps {
  id: string
}

interface DocNode {
  path?: string
  type?: string
  text?: string
  format?: Record<string, unknown>
  children?: DocNode[]
}

interface OfficeReadResult {
  ok?: boolean
  value?: { node?: unknown }
  message?: string
}

interface OfficeBatchResult {
  ok?: boolean
  value?: { summary?: { atomicRolledBack?: boolean } }
  message?: string
}

/** 段落内 run：文本 + 格式，base* 为加载时基线（dirty 判定用）。 */
interface ParaRun {
  path: string
  text: string
  bold: boolean
  italic: boolean
  size: string
  color: string
  baseText: string
  baseBold: boolean
  baseItalic: boolean
  baseSize: string
  baseColor: string
}

/** 本地段落：既有段落带 path，新增段落 isNew 且无 path。 */
interface Para {
  key: string
  path?: string
  text: string
  isNew: boolean
  runs: ParaRun[]
}

interface Cell {
  path: string
  text: string
  baseText: string
}

interface TableRow {
  path: string
  cells: Cell[]
}

interface DocTable {
  path: string
  rows: TableRow[]
}

interface ParsedDoc {
  paras: Para[]
  tables: DocTable[]
}

function boolOf(v: unknown): boolean {
  return v === true
}

function strOf(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

/**
 * 从 office:read /body --depth 3 的 data 信封解析段落与表格。
 * body 节点 children 中 type==='paragraph' 且带 path 的才是段落（排除 sectPr）；
 * type==='table' 的往下走 row → cell（兼容 tr/tc/table-cell 命名）。
 * 解析不出 body → null（调用方走错误提示）。
 */
function parseDoc(node: unknown): ParsedDoc | null {
  const data = node as { results?: unknown[] } | null | undefined
  const body = data?.results?.[0] as DocNode | undefined
  if (!body || body.type !== 'body') return null
  const paras: Para[] = []
  const tables: DocTable[] = []
  for (const child of body.children ?? []) {
    if (!child.path) continue
    if (child.type === 'paragraph') {
      const runs: ParaRun[] = []
      for (const r of child.children ?? []) {
        if ((r.type !== 'run' && r.type !== 'r') || !r.path) continue
        const f = r.format ?? {}
        runs.push({
          path: r.path,
          text: r.text ?? '',
          bold: boolOf(f.bold),
          italic: boolOf(f.italic),
          size: strOf(f.size),
          color: strOf(f.color),
          baseText: r.text ?? '',
          baseBold: boolOf(f.bold),
          baseItalic: boolOf(f.italic),
          baseSize: strOf(f.size),
          baseColor: strOf(f.color),
        })
      }
      paras.push({ key: child.path, path: child.path, text: child.text ?? '', isNew: false, runs })
    } else if (child.type === 'table') {
      const rows: TableRow[] = []
      for (const tr of child.children ?? []) {
        if ((tr.type !== 'row' && tr.type !== 'tr') || !tr.path) continue
        const cells: Cell[] = []
        for (const tc of tr.children ?? []) {
          const isCell = tc.type === 'cell' || tc.type === 'tc' || tc.type === 'table-cell'
          if (!isCell || !tc.path) continue
          cells.push({ path: tc.path, text: tc.text ?? '', baseText: tc.text ?? '' })
        }
        rows.push({ path: tr.path, cells })
      }
      tables.push({ path: child.path, rows })
    }
  }
  return { paras, tables }
}

export function DocxPanel({ id }: DocxPanelProps): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings
  const { message } = App.useApp()

  const [paras, setParas] = useState<Para[]>([])
  const [tables, setTables] = useState<DocTable[]>([])
  const [removed, setRemoved] = useState<string[]>([])
  const [newText, setNewText] = useState('')
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [previewKey, setPreviewKey] = useState(0)

  const baseRef = useRef<Record<string, string>>({})
  const newSeq = useRef(0)

  const load = useCallback(
    async (quiet = false) => {
      if (!quiet) setLoading(true)
      setLoadError(null)
      try {
        const res = (await window.api.officeRead({ id, path: '/body', depth: 3 })) as OfficeReadResult
        if (res?.ok && res.value?.node != null) {
          const parsed = parseDoc(res.value.node)
          if (parsed === null) {
            setLoadError(locale === 'zh' ? '无法解析文档段落。' : 'Failed to parse document paragraphs.')
          } else {
            baseRef.current = Object.fromEntries(parsed.paras.map((p) => [p.path as string, p.text]))
            setParas(parsed.paras)
            setTables(parsed.tables)
            setRemoved([])
          }
        } else {
          setLoadError(res?.message || (locale === 'zh' ? '读取文档失败。' : 'Failed to read document.'))
        }
      } catch {
        setLoadError(locale === 'zh' ? '读取文档失败。' : 'Failed to read document.')
      } finally {
        if (!quiet) setLoading(false)
      }
    },
    [id, locale],
  )

  useEffect(() => {
    void load()
  }, [load])

  const updatePara = useCallback((key: string, text: string) => {
    setParas((prev) => prev.map((p) => (p.key === key && p.text !== text ? { ...p, text } : p)))
  }, [])

  const updateRun = useCallback((paraKey: string, runPath: string, patch: Partial<ParaRun>) => {
    setParas((prev) =>
      prev.map((p) =>
        p.key === paraKey
          ? { ...p, runs: p.runs.map((r) => (r.path === runPath ? { ...r, ...patch } : r)) }
          : p,
      ),
    )
  }, [])

  const toggleRunFormat = useCallback((paraKey: string, runPath: string, fmt: 'bold' | 'italic') => {
    setParas((prev) =>
      prev.map((p) =>
        p.key === paraKey
          ? { ...p, runs: p.runs.map((r) => (r.path === runPath ? { ...r, [fmt]: !r[fmt] } : r)) }
          : p,
      ),
    )
  }, [])

  const updateCell = useCallback((tablePath: string, rowPath: string, cellPath: string, text: string) => {
    setTables((prev) =>
      prev.map((t) =>
        t.path === tablePath
          ? {
              ...t,
              rows: t.rows.map((row) =>
                row.path === rowPath
                  ? { ...row, cells: row.cells.map((c) => (c.path === cellPath ? { ...c, text } : c)) }
                  : row,
              ),
            }
          : t,
      ),
    )
  }, [])

  const removePara = useCallback((key: string) => {
    setParas((prev) => {
      const target = prev.find((p) => p.key === key)
      if (!target) return prev
      if (!target.isNew && target.path) {
        setRemoved((r) => (r.includes(target.path as string) ? r : [...r, target.path as string]))
      }
      return prev.filter((p) => p.key !== key)
    })
  }, [])

  const addPara = useCallback(() => {
    const text = newText.trim()
    if (!text) return
    newSeq.current += 1
    setParas((prev) => [...prev, { key: `new-${newSeq.current}`, text, isNew: true, runs: [] }])
    setNewText('')
  }, [newText])

  const runDirty = useCallback((r: ParaRun) => {
    return (
      r.text !== r.baseText ||
      r.bold !== r.baseBold ||
      r.italic !== r.baseItalic ||
      r.size !== r.baseSize ||
      r.color !== r.baseColor
    )
  }, [])

  const dirtyCount =
    paras.filter(
      (p) =>
        p.isNew ||
        (p.path && p.text !== (baseRef.current[p.path] ?? '')) ||
        p.runs.some(runDirty),
    ).length +
    removed.length +
    tables.flatMap((t) => t.rows.flatMap((row) => row.cells)).filter((c) => c.text !== c.baseText).length

  const handleSave = useCallback(async () => {
    if (dirtyCount === 0 || saving) return
    setSaving(true)
    try {
      // 段落文本整段变化且其 run 未被单独编辑过 → 段落级 set；run 有 dirty 时 run set 优先。
      const modified = paras.filter(
        (p): p is Para & { path: string } =>
          !p.isNew && !!p.path && p.text !== (baseRef.current[p.path] ?? '') && !p.runs.some(runDirty),
      )
      const runSets = paras.flatMap((p) =>
        p.runs.filter(runDirty).map((r) => {
          const props: Record<string, string> = {}
          if (r.text !== r.baseText) props.text = r.text
          if (r.bold !== r.baseBold) props.bold = String(r.bold)
          if (r.italic !== r.baseItalic) props.italic = String(r.italic)
          if (r.size !== r.baseSize) props.size = r.size
          if (r.color !== r.baseColor) props.color = r.color
          return { op: 'set' as const, path: r.path, props }
        }),
      )
      const cellSets = tables.flatMap((t) =>
        t.rows.flatMap((row) =>
          row.cells
            .filter((c) => c.text !== c.baseText)
            .map((c) => ({ op: 'set' as const, path: c.path, props: { text: c.text } })),
        ),
      )
      const adds = paras.filter((p) => p.isNew)

      // removes + sets + adds in one officeBatch (atomic rollback). Any failure
      // calls load(true) to rebuild paragraph list + baseline.

      const batchCommands = [
        ...removed.map((path) => ({ op: 'remove' as const, path })),
        ...modified.map((p) => ({ op: 'set' as const, path: p.path, props: { text: p.text } })),
        ...runSets,
        ...cellSets,
        ...adds.map((p) => ({
          op: 'add' as const,
          parent: '/body',
          type: 'paragraph',
          props: { text: p.text },
        })),
      ]

      if (batchCommands.length > 0) {
        const res = (await window.api.officeBatch({ id, commands: batchCommands })) as OfficeBatchResult
        if (!res?.ok) {
          await load(true)
          if (res?.value?.summary?.atomicRolledBack) {
            message.error(
              locale === 'zh' ? '部分写入失败，已整体回滚。' : 'Some writes failed; rolled back.',
            )
          } else {
            message.error(res?.message || (locale === 'zh' ? '保存失败。' : 'Save failed.'))
          }
          return
        }
      }

      message.success(locale === 'zh' ? '已保存' : 'Saved')
      await load(true)
      setPreviewKey((k) => k + 1)
    } catch (e) {
      await load(true)
      message.error(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }, [dirtyCount, saving, paras, tables, removed, id, locale, message, load, runDirty])

  return (
    <div className="ft-office-docx">
      <div className="ft-office-docx-preview">
        <OfficePreview key={previewKey} id={id} sub="docx" />
      </div>

      <div className="ft-office-sheet-actions">
        <Button
          type="primary"
          size="small"
          icon={<SaveOutlined />}
          loading={saving}
          disabled={dirtyCount === 0 || saving}
          onClick={handleSave}
        >
          {locale === 'zh' ? '保存' : 'Save'}
        </Button>
        {dirtyCount > 0 && (
          <Text type="secondary" style={{ fontSize: 12, marginLeft: 8 }}>
            {locale === 'zh' ? `${dirtyCount} 项待保存` : `${dirtyCount} change(s) pending`}
          </Text>
        )}
      </div>

      {loading ? (
        <div className="ft-office-sheet-loading">
          <Spin size="small" />
        </div>
      ) : loadError ? (
        <Alert type="error" showIcon message={loadError} />
      ) : paras.length === 0 && tables.length === 0 ? (
        <Empty description={locale === 'zh' ? '暂无内容' : 'No content'} />
      ) : (
        <>
          <List
            size="small"
            dataSource={paras}
            renderItem={(p) => (
              <List.Item
                actions={[
                  <Button
                    key="delete"
                    type="text"
                    size="small"
                    danger
                    icon={<DeleteOutlined />}
                    aria-label={locale === 'zh' ? '删除段落' : 'Delete paragraph'}
                    onClick={() => removePara(p.key)}
                  />,
                ]}
              >
                <div style={{ width: '100%' }}>
                  <Input.TextArea
                    autoSize={{ minRows: 1, maxRows: 6 }}
                    value={p.text}
                    onChange={(e) => updatePara(p.key, e.target.value)}
                  />
                  {p.runs.length > 0 && (
                    <div className="ft-office-docx-runs">
                      {p.runs.map((r) => (
                        <div key={r.path} className="ft-office-docx-run">
                          <Input
                            size="small"
                            className="ft-office-docx-run-text"
                            value={r.text}
                            onChange={(e) => updateRun(p.key, r.path, { text: e.target.value })}
                          />
                          <Button
                            size="small"
                            type={r.bold ? 'primary' : 'text'}
                            className="ft-office-docx-run-btn"
                            onClick={() => toggleRunFormat(p.key, r.path, 'bold')}
                          >
                            B
                          </Button>
                          <Button
                            size="small"
                            type={r.italic ? 'primary' : 'text'}
                            className="ft-office-docx-run-btn"
                            onClick={() => toggleRunFormat(p.key, r.path, 'italic')}
                          >
                            I
                          </Button>
                          <Input
                            size="small"
                            className="ft-office-docx-run-size"
                            value={r.size}
                            placeholder="11pt"
                            onChange={(e) => updateRun(p.key, r.path, { size: e.target.value })}
                          />
                          <Input
                            size="small"
                            className="ft-office-docx-run-color"
                            value={r.color}
                            placeholder="#000000"
                            onChange={(e) => updateRun(p.key, r.path, { color: e.target.value })}
                          />
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </List.Item>
            )}
          />
          {tables.map((t) => (
            <div key={t.path} className="ft-office-docx-table">
              <table className="ft-office-docx-table-grid">
                <tbody>
                  {t.rows.map((row) => (
                    <tr key={row.path}>
                      {row.cells.map((cell) => (
                        <td key={cell.path}>
                          <Input
                            size="small"
                            value={cell.text}
                            onChange={(e) => updateCell(t.path, row.path, cell.path, e.target.value)}
                          />
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
        </>
      )}

      <div className="ft-office-docx-add">
        <Input
          size="small"
          placeholder={locale === 'zh' ? '新段落文本' : 'New paragraph text'}
          value={newText}
          onChange={(e) => setNewText(e.target.value)}
          onPressEnter={() => addPara()}
          disabled={saving}
        />
        <Button size="small" icon={<PlusOutlined />} disabled={!newText.trim() || saving} onClick={addPara}>
          {locale === 'zh' ? '添加段落' : 'Add paragraph'}
        </Button>
      </div>
    </div>
  )
}

export default DocxPanel
