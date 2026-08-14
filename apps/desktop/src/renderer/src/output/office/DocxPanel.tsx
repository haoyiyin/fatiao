import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert, App, Button, Empty, Input, List, Spin, Typography } from 'antd'
import { DeleteOutlined, PlusOutlined, SaveOutlined } from '@ant-design/icons'
import { useSettings } from '../../state/SettingsContext'

const { Text } = Typography

interface DocxPanelProps {
  id: string
}

interface ParaNode {
  path?: string
  type?: string
  text?: string
  children?: ParaNode[]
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

interface OfficeWriteResult {
  ok?: boolean
  message?: string
}

/** 本地段落：既有段落带 path，新增段落 isNew 且无 path。 */
interface Para {
  key: string
  path?: string
  text: string
  isNew: boolean
}

/**
 * 从 office:read /body --depth 2 的 data 信封解析段落。
 * body 节点 children 中 type==='paragraph' 且带 path 的才是段落（排除 sectPr）。
 * 解析不出 body → null（调用方走错误提示）。
 */
function parseParagraphs(node: unknown): Para[] | null {
  const data = node as { results?: unknown[] } | null | undefined
  const body = data?.results?.[0] as ParaNode | undefined
  if (!body || body.type !== 'body') return null
  const paras: Para[] = []
  for (const child of body.children ?? []) {
    if (child.type !== 'paragraph' || !child.path) continue
    paras.push({ key: child.path, path: child.path, text: child.text ?? '', isNew: false })
  }
  return paras
}

export function DocxPanel({ id }: DocxPanelProps): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings
  const { message } = App.useApp()

  const [paras, setParas] = useState<Para[]>([])
  const [removed, setRemoved] = useState<string[]>([])
  const [newText, setNewText] = useState('')
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const baseRef = useRef<Record<string, string>>({})
  const newSeq = useRef(0)

  const load = useCallback(
    async (quiet = false) => {
      if (!quiet) setLoading(true)
      setLoadError(null)
      try {
        const res = (await window.api.officeRead({ id, path: '/body', depth: 2 })) as OfficeReadResult
        if (res?.ok && res.value?.node != null) {
          const parsed = parseParagraphs(res.value.node)
          if (parsed === null) {
            setLoadError(locale === 'zh' ? '无法解析文档段落。' : 'Failed to parse document paragraphs.')
          } else {
            baseRef.current = Object.fromEntries(parsed.map((p) => [p.path as string, p.text]))
            setParas(parsed)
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
    setParas((prev) => [...prev, { key: `new-${newSeq.current}`, text, isNew: true }])
    setNewText('')
  }, [newText])

  const dirtyCount =
    paras.filter((p) => p.isNew || (p.path && p.text !== (baseRef.current[p.path] ?? ''))).length +
    removed.length

  const handleSave = useCallback(async () => {
    if (dirtyCount === 0 || saving) return
    setSaving(true)
    try {
      const modified = paras.filter(
        (p): p is Para & { path: string } =>
          !p.isNew && !!p.path && p.text !== (baseRef.current[p.path] ?? ''),
      )
      const adds = paras.filter((p) => p.isNew)

      // phase 2: merge add/remove into officeBatch for atomic rollback.
      // v1 runs three sequential segments (remove → set → add); any failure
      // calls load(true) to rebuild paragraph list + baseline before returning.

      for (const path of removed) {
        const res = (await window.api.officeWrite({ id, op: 'remove', path })) as OfficeWriteResult
        if (!res?.ok) {
          await load(true)
          message.error(res?.message || (locale === 'zh' ? '删除段落失败。' : 'Failed to remove paragraph.'))
          return
        }
      }

      if (modified.length > 0) {
        const res = (await window.api.officeBatch({
          id,
          commands: modified.map((p) => ({ op: 'set' as const, path: p.path, props: { text: p.text } })),
        })) as OfficeBatchResult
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

      for (const p of adds) {
        const res = (await window.api.officeWrite({
          id,
          op: 'add',
          path: '/body',
          type: 'paragraph',
          props: { text: p.text },
        })) as OfficeWriteResult
        if (!res?.ok) {
          await load(true)
          message.error(res?.message || (locale === 'zh' ? '添加段落失败。' : 'Failed to add paragraph.'))
          return
        }
      }

      message.success(locale === 'zh' ? '已保存' : 'Saved')
      await load(true)
    } catch (e) {
      await load(true)
      message.error(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }, [dirtyCount, saving, paras, removed, id, locale, message, load])

  return (
    <div className="ft-office-docx">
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

      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 8 }}
        message={
          locale === 'zh'
            ? 'v1 编辑段落文本，段内样式（加粗/颜色）不保留'
            : 'v1 edits paragraph text; inline styles (bold/color) are not preserved'
        }
      />

      {loading ? (
        <div className="ft-office-sheet-loading">
          <Spin size="small" />
        </div>
      ) : loadError ? (
        <Alert type="error" showIcon message={loadError} />
      ) : paras.length === 0 ? (
        <Empty description={locale === 'zh' ? '暂无段落' : 'No paragraphs'} />
      ) : (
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
              <Input.TextArea
                autoSize={{ minRows: 1, maxRows: 6 }}
                value={p.text}
                onChange={(e) => updatePara(p.key, e.target.value)}
              />
            </List.Item>
          )}
        />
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
