import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, App, Button, Input, Spin, Table, Tabs, Tooltip, Typography } from 'antd'
import type { TableProps } from 'antd'
import { SaveOutlined } from '@ant-design/icons'
import { t } from '../../i18n/i18n'
import { useSettings } from '../../state/SettingsContext'

const { Text } = Typography

const MAX_COLS = 64
const MAX_ROWS = 2000

interface SheetGridProps {
  id: string
}

interface CellNode {
  path?: string
  type?: string
  text?: string
  preview?: string
  formula?: string
  format?: { formula?: string; type?: string }
  children?: CellNode[]
}

interface OfficeReadResult {
  ok?: boolean
  value?: { node?: unknown }
  message?: string
}

interface OfficeBatchResult {
  ok?: boolean
  value?: { summary?: { succeeded?: number; failed?: number; total?: number; atomicRolledBack?: boolean } }
  message?: string
}

type Row = Record<string, string>

/** 0 → A, 1 → B, 25 → Z, 26 → AA */
function colLetter(c: number): string {
  let s = ''
  let n = c + 1
  while (n > 0) {
    const rem = (n - 1) % 26
    s = String.fromCharCode(65 + rem) + s
    n = Math.floor((n - 1) / 26)
  }
  return s
}

/** A → 0, B → 1, AA → 26 */
function lettersToIndex(letters: string): number {
  let idx = 0
  for (const ch of letters) {
    idx = idx * 26 + (ch.charCodeAt(0) - 64)
  }
  return idx - 1
}

/**
 * 从 office:read 返回的 node（= get --json 的 data 信封）解析二维格值。
 * sheet 节点 children 为 /row[N]，row children 为 cell；缺格/空行均安全。
 */
function parseSheet(
  node: unknown,
): { values: Record<string, string>; rows: number; cols: number } {
  const values: Record<string, string> = {}
  let maxR = -1
  let maxC = -1

  const data = node as { results?: unknown[] } | null | undefined
  const sheet = data?.results?.[0] as CellNode | undefined

  for (const row of sheet?.children ?? []) {
    if (row.type !== 'row') continue
    const rm = row.path?.match(/row\[(\d+)\]$/)
    if (!rm) continue
    const r = parseInt(rm[1], 10) - 1
    if (r < 0) continue
    maxR = Math.max(maxR, r)

    for (const cell of row.children ?? []) {
      if (cell.type !== 'cell') continue
      const seg = cell.path?.split('/').pop() ?? cell.preview ?? ''
      const cm = seg.match(/^([A-Z]+)\d+$/)
      if (!cm) continue
      const c = lettersToIndex(cm[1])
      if (c < 0) continue
      maxC = Math.max(maxC, c)
      const formula = cell.formula ?? cell.format?.formula
      const formulaText = typeof formula === 'string' ? formula.replace(/^=/, '') : ''
      values[`${r}:${c}`] = formulaText ? `=${formulaText}` : (cell.text ?? '')
    }
  }

  return { values, rows: maxR + 1, cols: maxC + 1 }
}

/**
 * 从 workbook 节点（get / --depth 2）解析所有 sheet。
 * sheet 子节点 path 形如 /发条，名称必须按原样使用。
 */
function parseSheets(node: unknown): { path: string; name: string }[] {
  const data = node as { results?: unknown[] } | null | undefined
  const wb = data?.results?.[0] as CellNode | undefined
  const sheets: { path: string; name: string }[] = []
  for (const child of wb?.children ?? []) {
    if (child.type !== 'sheet') continue
    const p = child.path ?? ''
    if (!p.startsWith('/') || p.length < 2) continue
    sheets.push({ path: p, name: p.slice(1) })
  }
  return sheets
}

export function SheetGrid({ id }: SheetGridProps): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings
  const { message, modal } = App.useApp()

  const [sheets, setSheets] = useState<{ path: string; name: string }[]>([])
  const [activePath, setActivePath] = useState<string | null>(null)
  const [values, setValues] = useState<Record<string, string>>({})
  const [dirty, setDirty] = useState<Record<string, string>>({})
  const [rowCount, setRowCount] = useState(0)
  const [colCount, setColCount] = useState(0)
  const [totalRows, setTotalRows] = useState(0)
  const [totalCols, setTotalCols] = useState(0)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const baseRef = useRef<Record<string, string>>({})
  const loadSeqRef = useRef(0)

  /** 读取 workbook 根，列出所有 sheet（get / --depth 2）。 */
  const discover = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const res = (await window.api.officeRead({ id, path: '/', depth: 2 })) as OfficeReadResult
      if (res?.ok && res.value?.node) {
        const found = parseSheets(res.value.node)
        if (found.length === 0) {
          setLoadError(locale === 'zh' ? '未找到工作表。' : 'No sheets found.')
          setLoading(false)
          return
        }
        setSheets(found)
        setActivePath(found[0].path)
      } else {
        setLoadError(res?.message || (locale === 'zh' ? '读取表格失败。' : 'Failed to read sheet.'))
        setLoading(false)
      }
    } catch {
      setLoadError(locale === 'zh' ? '读取表格失败。' : 'Failed to read sheet.')
      setLoading(false)
    }
  }, [id, locale])

  /** 读取单个 sheet（get /<sheetName> --depth 3）。 */
  const loadSheet = useCallback(
    async (path: string, quiet = false) => {
      if (!quiet) setLoading(true)
      setLoadError(null)
      const seq = ++loadSeqRef.current
      try {
        const res = (await window.api.officeRead({ id, path, depth: 3 })) as OfficeReadResult
        if (seq !== loadSeqRef.current) return
        if (res?.ok && res.value?.node) {
          const parsed = parseSheet(res.value.node)
          baseRef.current = parsed.values
          setValues(parsed.values)
          setDirty({})
          setTotalRows(parsed.rows)
          setTotalCols(parsed.cols)
          setRowCount(Math.min(parsed.rows, MAX_ROWS))
          setColCount(Math.min(parsed.cols, MAX_COLS))
        } else {
          setLoadError(res?.message || (locale === 'zh' ? '读取表格失败。' : 'Failed to read sheet.'))
        }
      } catch {
        if (seq === loadSeqRef.current) {
          setLoadError(locale === 'zh' ? '读取表格失败。' : 'Failed to read sheet.')
        }
      } finally {
        if (seq === loadSeqRef.current && !quiet) setLoading(false)
      }
    },
    [id, locale],
  )

  useEffect(() => {
    void discover()
  }, [discover])

  useEffect(() => {
    if (activePath) void loadSheet(activePath)
  }, [activePath, loadSheet])

  const updateCell = useCallback((r: number, c: number, val: string) => {
    const key = `${r}:${c}`
    setValues((prev) => {
      if (prev[key] === val) return prev
      return { ...prev, [key]: val }
    })
    setDirty((prev) => {
      const next = { ...prev }
      if (val === (baseRef.current[key] ?? '')) {
        delete next[key]
      } else {
        next[key] = val
      }
      return next
    })
  }, [])

  const dirtyCount = Object.keys(dirty).length

  const switchSheet = useCallback(
    (path: string) => {
      if (path === activePath) return
      setValues({})
      setDirty({})
      baseRef.current = {}
      setRowCount(0)
      setColCount(0)
      setActivePath(path)
    },
    [activePath],
  )

  const handleTabChange = useCallback(
    (key: string) => {
      if (key === activePath) return
      if (dirtyCount > 0) {
        modal.confirm({
          title: locale === 'zh' ? '切换工作表' : 'Switch sheet',
          content:
            locale === 'zh'
              ? '有未保存的修改，切换后将丢弃。'
              : 'Unsaved changes will be discarded. Continue?',
          okText: locale === 'zh' ? '丢弃并切换' : 'Discard & switch',
          cancelText: locale === 'zh' ? '取消' : 'Cancel',
          okButtonProps: { danger: true },
          onOk: () => switchSheet(key),
        })
      } else {
        switchSheet(key)
      }
    },
    [activePath, dirtyCount, locale, modal, switchSheet],
  )

  const handleSave = useCallback(async () => {
    const entries = Object.entries(dirty)
    if (entries.length === 0 || saving || !activePath) return
    setSaving(true)
    try {
      const commands = entries.map(([key, val]) => {
        const [r, c] = key.split(':').map(Number)
        const isFormula = val.startsWith('=')
        const props: Record<string, string> = isFormula
          ? { formula: val.replace(/^=/, '') }
          : { value: val }
        return {
          op: 'set' as const,
          path: `${activePath}/${colLetter(c)}${r + 1}`,
          props,
        }
      })
      const res = (await window.api.officeBatch({ id, commands })) as OfficeBatchResult
      if (res?.ok) {
        message.success(locale === 'zh' ? '已保存' : 'Saved')
        await loadSheet(activePath, true)
      } else {
        await loadSheet(activePath, true)
        const summary = res?.value?.summary
        if (summary?.atomicRolledBack) {
          message.error(
            locale === 'zh' ? '部分写入失败，已整体回滚。' : 'Some writes failed; rolled back.',
          )
        } else {
          message.error(res?.message || (locale === 'zh' ? '保存失败。' : 'Save failed.'))
        }
      }
    } catch (e) {
      await loadSheet(activePath, true)
      message.error(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }, [dirty, saving, id, activePath, locale, message, loadSheet])

  type StructOp = 'addRow' | 'addCol' | 'delRow' | 'delCol'

  const runStruct = useCallback(
    (op: StructOp) => {
      if (!activePath || saving || loading) return
      const run = async () => {
        setSaving(true)
        try {
          const commands: { op: 'add' | 'remove'; parent?: string; path?: string; type?: string }[] =
            op === 'addRow'
              ? [{ op: 'add', parent: activePath, type: 'row' }]
              : op === 'addCol'
                ? [{ op: 'add', parent: activePath, type: 'column' }]
                : op === 'delRow'
                  ? [{ op: 'remove', path: `${activePath}/row[${rowCount}]` }]
                  : [{ op: 'remove', path: `${activePath}/col[${colLetter(colCount - 1)}]` }]
          const res = (await window.api.officeBatch({ id, commands })) as OfficeBatchResult
          await loadSheet(activePath, true)
          if (res?.ok) {
            message.success(locale === 'zh' ? '已更新' : 'Updated')
          } else {
            const summary = res?.value?.summary
            if (summary?.atomicRolledBack) {
              message.error(
                locale === 'zh' ? '操作失败，已整体回滚。' : 'Operation failed; rolled back.',
              )
            } else {
              message.error(res?.message || (locale === 'zh' ? '操作失败。' : 'Operation failed.'))
            }
          }
        } catch (e) {
          await loadSheet(activePath, true)
          message.error(e instanceof Error ? e.message : String(e))
        } finally {
          setSaving(false)
        }
      }
      if (dirtyCount > 0) {
        modal.confirm({
          title: locale === 'zh' ? '修改表格结构' : 'Modify sheet structure',
          content:
            locale === 'zh'
              ? '有未保存的修改，继续将丢弃。'
              : 'Unsaved changes will be discarded. Continue?',
          okText: locale === 'zh' ? '丢弃并继续' : 'Discard & continue',
          cancelText: locale === 'zh' ? '取消' : 'Cancel',
          okButtonProps: { danger: true },
          onOk: run,
        })
      } else {
        void run()
      }
    },
    [activePath, saving, loading, rowCount, colCount, dirtyCount, id, locale, message, modal, loadSheet],
  )

  const dataSource = useMemo<Row[]>(() => {
    const rows: Row[] = []
    for (let r = 0; r < rowCount; r++) {
      const row: Row = { __key: String(r) }
      for (let c = 0; c < colCount; c++) {
        row[`c${c}`] = values[`${r}:${c}`] ?? ''
      }
      rows.push(row)
    }
    return rows
  }, [values, rowCount, colCount])

  const columns = useMemo<TableProps<Row>['columns']>(() => {
    const cols: NonNullable<TableProps<Row>['columns']> = []
    for (let c = 0; c < colCount; c++) {
      const dataIndex = `c${c}`
      cols.push({
        title: colLetter(c),
        dataIndex,
        key: dataIndex,
        width: 120,
        render: (v: string, record: Row) => {
          const r = Number(record.__key)
          const isFormula = typeof v === 'string' && v.startsWith('=')
          const cell = (
            <Input
              size="small"
              value={v ?? ''}
              onChange={(e) => updateCell(r, c, e.target.value)}
            />
          )
          return isFormula ? (
            <Tooltip
              title={
                locale === 'zh' ? '公式单元格仅显示原文本，不做计算' : 'Formula cells show raw text (no recalc)'
              }
            >
              {cell}
            </Tooltip>
          ) : (
            cell
          )
        },
      })
    }
    return cols
  }, [colCount, updateCell, locale])

  const overflow = totalRows > MAX_ROWS || totalCols > MAX_COLS

  return (
    <div className="ft-office-sheet">
      <div className="ft-office-sheet-actions">
        <Button
          size="small"
          disabled={saving || loading || !activePath}
          onClick={() => runStruct('addRow')}
        >
          {t(locale, 'output.sheet.addRow')}
        </Button>
        <Button
          size="small"
          disabled={saving || loading || !activePath}
          onClick={() => runStruct('addCol')}
        >
          {t(locale, 'output.sheet.addCol')}
        </Button>
        <Button
          size="small"
          disabled={saving || loading || !activePath || rowCount === 0}
          onClick={() => runStruct('delRow')}
        >
          {t(locale, 'output.sheet.delRow')}
        </Button>
        <Button
          size="small"
          disabled={saving || loading || !activePath || colCount === 0}
          onClick={() => runStruct('delCol')}
        >
          {t(locale, 'output.sheet.delCol')}
        </Button>
        <Button
          type="primary"
          size="small"
          icon={<SaveOutlined />}
          loading={saving}
          disabled={saving || loading || !activePath || dirtyCount === 0}
          onClick={handleSave}
        >
          {locale === 'zh' ? '保存' : 'Save'}
        </Button>
        {dirtyCount > 0 && (
          <Text type="secondary" style={{ fontSize: 12, marginLeft: 8 }}>
            {locale === 'zh' ? `${dirtyCount} 个单元格待保存` : `${dirtyCount} cell(s) pending`}
          </Text>
        )}
        <Text type="secondary" style={{ fontSize: 12, marginLeft: 'auto' }}>
          {locale === 'zh' ? '公式单元格仅显示原文本' : 'Formula cells show raw text'}
        </Text>
      </div>

      {overflow && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 8 }}
          message={
            locale === 'zh'
              ? `表格过大，仅展示前 ${MAX_ROWS} 行 × ${MAX_COLS} 列。`
              : `Sheet too large; showing first ${MAX_ROWS} rows × ${MAX_COLS} cols.`
          }
        />
      )}

      {sheets.length > 0 && (
        <Tabs
          size="small"
          activeKey={activePath ?? undefined}
          items={sheets.map((s) => ({ key: s.path, label: s.name }))}
          onChange={handleTabChange}
          style={{ marginBottom: 8 }}
        />
      )}

      {loading ? (
        <div className="ft-office-sheet-loading">
          <Spin size="small" />
        </div>
      ) : loadError ? (
        <Alert type="error" showIcon message={loadError} />
      ) : (
        <Table<Row>
          size="small"
          rowKey="__key"
          columns={columns}
          dataSource={dataSource}
          pagination={false}
          virtual
          scroll={{ x: 'max-content', y: 520 }}
        />
      )}
    </div>
  )
}

export default SheetGrid
