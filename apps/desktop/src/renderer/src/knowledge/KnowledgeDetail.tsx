import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, List, Empty, Typography, App, Space, Tag } from 'antd'
import { ArrowLeftOutlined, DeleteOutlined, UploadOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t, type MessageKey } from '../i18n/i18n'
import type { ApiResult, KB, KBFile } from './kbTypes'
import { formatSize, fileStatusColor } from './kbTypes'

const { Text } = Typography

const api = (): Window['api'] => (window as unknown as Window).api

interface DraftAdd {
  pickId: string
  name: string
  ext: string
  size: number
}

export default function KnowledgeDetail(props: {
  kb: KB
  onBack: () => void
  onRefresh: () => Promise<void>
}): JSX.Element {
  const { kb, onBack, onRefresh } = props
  const { modal, message: msg } = App.useApp()
  const { settings } = useSettings()
  const { locale } = settings
  const [draftAdds, setDraftAdds] = useState<DraftAdd[]>([])
  const [draftRemoveIds, setDraftRemoveIds] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const draftAddsRef = useRef(draftAdds)
  draftAddsRef.current = draftAdds
  const savingRef = useRef(false)

  useEffect(() => {
    const id = kb.id
    return () => {
      // Commit already consumes pickIds; do not drop them out from under ingest.
      if (savingRef.current) return
      const leftover = draftAddsRef.current.map((p) => p.pickId)
      if (leftover.length > 0) void api().kbDropPicks(id, leftover)
    }
  }, [kb.id])

  const dirty = draftAdds.length > 0 || draftRemoveIds.length > 0

  const visibleFiles = useMemo(() => {
    const remove = new Set(draftRemoveIds)
    return kb.files.filter((f) => !remove.has(f.id))
  }, [kb.files, draftRemoveIds])

  const discardDraft = useCallback(() => {
    if (savingRef.current) return
    const ids = draftAdds.map((p) => p.pickId)
    if (ids.length > 0) void api().kbDropPicks(kb.id, ids)
    setDraftAdds([])
    setDraftRemoveIds([])
    onBack()
  }, [draftAdds, kb.id, onBack])

  const requestBack = useCallback(() => {
    if (savingRef.current) return
    if (!dirty) {
      onBack()
      return
    }
    modal.confirm({
      title: t(locale, 'kb.unsavedTitle'),
      content: t(locale, 'kb.unsavedBody'),
      okText: t(locale, 'common.confirm'),
      cancelText: t(locale, 'common.cancel'),
      centered: true,
      onOk: () => discardDraft(),
    })
  }, [dirty, locale, modal, onBack, discardDraft, saving])

  const handlePick = async () => {
    if (savingRef.current) return
    try {
      const res = (await api().kbPickFiles(kb.id)) as ApiResult<{
        files?: DraftAdd[]
        skipped?: { name: string; error: string }[]
      }>
      if (!res?.ok) {
        msg.error(res?.message || t(locale, 'kb.uploadFailed'))
        return
      }
      const files = Array.isArray(res.value?.files) ? res.value.files : []
      const skipped = Array.isArray(res.value?.skipped) ? res.value.skipped : []
      if (skipped.length > 0) {
        msg.error(skipped[0]!.error + (skipped.length > 1 ? ` ×${skipped.length}` : ''))
      }
      if (files.length === 0) return
      setDraftAdds((prev) => {
        const seen = new Set(prev.map((p) => p.pickId))
        return [...prev, ...files.filter((f) => f.pickId && !seen.has(f.pickId))]
      })
    } catch {
      msg.error(t(locale, 'kb.uploadFailed'))
    }
  }

  const dropDraftAdd = (pickId: string) => {
    setDraftAdds((prev) => prev.filter((p) => p.pickId !== pickId))
    void api().kbDropPicks(kb.id, [pickId])
  }

  const markRemove = (f: KBFile) => {
    modal.confirm({
      title: t(locale, 'kb.deleteFileConfirmTitle'),
      content: t(locale, 'kb.deleteFileConfirmBody', { name: f.name }),
      okText: t(locale, 'common.delete'),
      cancelText: t(locale, 'common.cancel'),
      okButtonProps: { danger: true },
      centered: true,
      onOk: () => {
        setDraftRemoveIds((prev) => (prev.includes(f.id) ? prev : [...prev, f.id]))
      },
    })
  }

  const handleSave = async () => {
    if (!dirty || savingRef.current) return
    savingRef.current = true
    setSaving(true)
    try {
      const res = (await api().kbCommitFiles(
        kb.id,
        draftAdds.map((p) => p.pickId),
        draftRemoveIds,
      )) as ApiResult<{ consumedPickIds?: string[]; removed?: string[] }>
      const consumed = new Set(res?.ok ? (res.value?.consumedPickIds ?? []) : [])
      const removed = new Set(res?.ok ? (res.value?.removed ?? []) : [])
      if (res?.ok) {
        setDraftAdds((prev) => prev.filter((p) => !consumed.has(p.pickId)))
        setDraftRemoveIds((prev) => prev.filter((id) => !removed.has(id)))
      }
      await onRefresh()
      if (!res?.ok) {
        msg.error(res?.message || t(locale, 'kb.commitFailed'))
        return
      }
      msg.success(t(locale, 'kb.saveSuccess'))
    } catch {
      msg.error(t(locale, 'kb.commitFailed'))
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  return (
    <div className="ft-auto-panel ft-skills-panel">
      <div className="ft-skills-header">
        <Space size={8} style={{ minWidth: 0, flex: 1 }}>
          <Button
            type="text"
            size="small"
            icon={<ArrowLeftOutlined />}
            onClick={requestBack}
            disabled={saving}
            title={t(locale, 'kb.back')}
            aria-label={t(locale, 'kb.back')}
          />
          <Text strong ellipsis style={{ fontSize: 14, color: 'var(--ft-text-title)' }}>
            {kb.name}
          </Text>
        </Space>
        <Space>
          <Button
            size="small"
            icon={<UploadOutlined />}
            onClick={() => void handlePick()}
            disabled={saving}
            title={t(locale, 'kb.upload')}
            aria-label={t(locale, 'kb.upload')}
          >
            {t(locale, 'kb.upload')}
          </Button>
          <Button
            size="small"
            type="primary"
            disabled={!dirty}
            loading={saving}
            onClick={() => void handleSave()}
          >
            {t(locale, 'kb.save')}
          </Button>
        </Space>
      </div>

      <div className="ft-skills-body">
        {visibleFiles.length === 0 && draftAdds.length === 0 ? (
          <Empty description={t(locale, 'kb.noFiles')} style={{ marginTop: 40 }} />
        ) : (
          <List
            size="small"
            dataSource={[
              ...visibleFiles.map((f) => ({ kind: 'file' as const, file: f })),
              ...draftAdds.map((p) => ({ kind: 'draft' as const, draft: p })),
            ]}
            renderItem={(item) => {
              if (item.kind === 'draft') {
                const p = item.draft
                return (
                  <List.Item>
                    <Space size={8} style={{ width: '100%', flexWrap: 'wrap' }}>
                      <Text ellipsis style={{ maxWidth: 320 }}>
                        {p.name}
                      </Text>
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        .{p.ext} · {formatSize(p.size)}
                      </Text>
                      <Tag>{t(locale, 'kb.draftAdded')}</Tag>
                      <Button
                        type="text"
                        size="small"
                        danger
                        icon={<DeleteOutlined />}
                        title={t(locale, 'kb.deleteFile')}
                        aria-label={t(locale, 'kb.deleteFile')}
                        onClick={() => dropDraftAdd(p.pickId)}
                        disabled={saving}
                        style={{ marginLeft: 'auto' }}
                      />
                    </Space>
                  </List.Item>
                )
              }
              const f = item.file
              return (
                <List.Item>
                  <Space size={8} style={{ width: '100%', flexWrap: 'wrap' }}>
                    <Text ellipsis style={{ maxWidth: 320 }}>
                      {f.name}
                    </Text>
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      .{f.ext} · {formatSize(f.size)}
                    </Text>
                    {f.status === 'pending' ? (
                      <Tag color="processing">{t(locale, 'kb.uploading')}</Tag>
                    ) : (
                      <Tag color={fileStatusColor[f.status]}>
                        {t(
                          locale,
                          `kb.status${f.status[0].toUpperCase()}${f.status.slice(1)}` as MessageKey,
                        )}
                      </Tag>
                    )}
                    {f.status === 'done' && f.chunks != null ? (
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        {f.chunks} chunks
                      </Text>
                    ) : null}
                    {f.status === 'error' && f.error ? (
                      <Text type="danger" style={{ fontSize: 12 }}>
                        {f.error}
                      </Text>
                    ) : null}
                    <Button
                      type="text"
                      size="small"
                      danger
                      icon={<DeleteOutlined />}
                      title={t(locale, 'kb.deleteFile')}
                      aria-label={t(locale, 'kb.deleteFile')}
                      onClick={() => markRemove(f)}
                      disabled={saving}
                      style={{ marginLeft: 'auto' }}
                    />
                  </Space>
                </List.Item>
              )
            }}
          />
        )}
      </div>
    </div>
  )
}
