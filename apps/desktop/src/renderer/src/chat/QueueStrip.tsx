import { useState, useCallback, type KeyboardEvent } from 'react'
import { Button, Input, App } from 'antd'
import { EditOutlined, DeleteOutlined, CheckOutlined, CloseOutlined, ArrowUpOutlined } from '@ant-design/icons'
import type { AppLocale } from '../i18n/i18n'
import { t } from '../i18n/i18n'
import type { QueuedMessage } from '../types/session'

interface QueueStripProps {
  items: QueuedMessage[]
  locale: AppLocale
  /** Mirror mode: edits the entry by promoting the original + sending the new text (edit = resend). */
  onUpdate: (id: string, text: string) => boolean
  onCancel: (id: string) => void
  /** Promote a queued message and steer now (busy session only). */
  onSendNow?: (id: string) => Promise<boolean>
  /** Snapshot: whether this session's queue is busy (button gated on this). */
  canSendNow?: boolean
  /** Whether single-entry cancel is available. Mirror mode hides it (TODO(P3)). */
  canCancel?: boolean
}

export default function QueueStrip({ items, locale, onUpdate, onCancel, onSendNow, canSendNow, canCancel = true }: QueueStripProps): JSX.Element | null {
  const { message: msg } = App.useApp()
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState('')
  const [pendingId, setPendingId] = useState<string | null>(null)

  const startEdit = useCallback((item: QueuedMessage) => {
    setEditingId(item.id)
    setEditDraft(item.text)
  }, [])

  const commitEdit = useCallback(() => {
    if (editingId === null) return
    const trimmed = editDraft.trim()
    if (!trimmed) {
      // empty reject — stay in edit, keep draft
      msg.warning(t(locale, 'queue.emptyReject'))
      return
    }
    if (onUpdate(editingId, trimmed)) {
      setEditingId(null)
    }
  }, [editingId, editDraft, onUpdate, locale])

  const discardEdit = useCallback(() => {
    setEditingId(null)
  }, [])

  const onInputKeyDown = useCallback(
    (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        commitEdit()
      } else if (e.key === 'Escape') {
        e.preventDefault()
        discardEdit()
      }
    },
    [commitEdit, discardEdit]
  )

  if (items.length === 0) return null

  return (
    <div className="ft-queue-strip" aria-label={t(locale, 'queue.label')}>
      {items.map((item) => {
        const editing = editingId === item.id
        return (
          <div key={item.id} className="ft-queue-item">
            {editing ? (
              <>
                <Input
                  className="ft-queue-input"
                  value={editDraft}
                  onChange={(e) => setEditDraft(e.target.value)}
                  onKeyDown={onInputKeyDown}
                  onBlur={commitEdit}
                  autoFocus
                  size="small"
                  variant="borderless"
                />
                <div className="ft-queue-actions">
                  <Button
                    className="ft-queue-btn"
                    size="small"
                    type="text"
                    icon={<CheckOutlined />}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={commitEdit}
                    title={t(locale, 'queue.save')}
                    aria-label={t(locale, 'queue.save')}
                  />
                  <Button
                    className="ft-queue-btn"
                    size="small"
                    type="text"
                    icon={<CloseOutlined />}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={discardEdit}
                    title={t(locale, 'queue.cancel')}
                    aria-label={t(locale, 'queue.cancel')}
                  />
                </div>
              </>
            ) : (
              <>
                <span className="ft-queue-text">{item.text}</span>
                <div className="ft-queue-actions">
                  {onSendNow && canSendNow && (
                    <Button
                      className="ft-queue-btn"
                      size="small"
                      type="text"
                      icon={<ArrowUpOutlined />}
                      disabled={pendingId === item.id}
                      onClick={async () => {
                        if (pendingId === item.id) return
                        setPendingId(item.id)
                        try {
                          await onSendNow(item.id)
                        } finally {
                          setPendingId(null)
                        }
                      }}
                      title={t(locale, 'queue.sendNow')}
                      aria-label={t(locale, 'queue.sendNow')}
                    />
                  )}
                  <Button
                    className="ft-queue-btn"
                    size="small"
                    type="text"
                    icon={<EditOutlined />}
                    onClick={() => startEdit(item)}
                    title={t(locale, 'queue.editHint')}
                    aria-label={t(locale, 'queue.edit')}
                  />
                  {canCancel && (
                    <Button
                      className="ft-queue-btn"
                      size="small"
                      type="text"
                      icon={<DeleteOutlined />}
                      onClick={() => onCancel(item.id)}
                      title={t(locale, 'queue.delete')}
                      aria-label={t(locale, 'queue.delete')}
                    />
                  )}
                </div>
              </>
            )}
          </div>
        )
      })}
    </div>
  )
}
