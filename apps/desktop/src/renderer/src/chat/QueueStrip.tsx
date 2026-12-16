import { useState, useCallback, useRef, type KeyboardEvent } from 'react'
import { Button, Input, App } from 'antd'
import { EditOutlined, DeleteOutlined, CheckOutlined, CloseOutlined, ArrowUpOutlined } from '@ant-design/icons'
import type { AppLocale } from '../i18n/i18n'
import { t } from '../i18n/i18n'
import type { QueuedMessage } from '../types/session'

interface QueueStripProps {
  items: QueuedMessage[]
  locale: AppLocale
  /** In-place via agent:queueEdit; ↑ is promote. */
  onUpdate: (id: string, text: string) => boolean | Promise<boolean>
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
  const committingRef = useRef(false)
  const skipBlurRef = useRef(false)

  const startEdit = useCallback((item: QueuedMessage) => {
    skipBlurRef.current = false
    committingRef.current = false
    setEditingId(item.id)
    setEditDraft(item.text)
  }, [])

  const commitEdit = useCallback(async () => {
    if (editingId === null) return
    if (committingRef.current) return
    const trimmed = editDraft.trim()
    if (!trimmed) {
      // Do NOT arm skipBlurRef here: an empty submit is rejected, but the edit
      // session must still close so a failed/empty blur cannot trap the input.
      msg.warning(t(locale, 'queue.emptyReject'))
      setEditingId(null)
      return
    }
    committingRef.current = true
    try {
      await onUpdate(editingId, trimmed)
    } catch {
      // A failed update must still exit edit mode — never leave the user trapped.
    } finally {
      // Unconditionally close edit mode on blur/Enter completion (mirror or held row).
      setEditingId(null)
    }
  }, [editingId, editDraft, onUpdate, locale])

  const discardEdit = useCallback(() => {
    skipBlurRef.current = false
    committingRef.current = false
    setEditingId(null)
  }, [])

  const onInputKeyDown = useCallback(
    (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return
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

  // Held after Stop: main keeps these rows and the next send drains them, so ↑ is
  // gone but every row stays visible and cancellable.
  const held = canSendNow === false

  return (
    <div className="ft-queue-strip" aria-label={t(locale, 'queue.label')}>
      {held && (
        <div style={{ fontSize: 12, lineHeight: '16px', color: 'var(--ft-text-muted)' }}>
          {t(locale, 'queue.held')}
        </div>
      )}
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
                  onBlur={() => { if (skipBlurRef.current) { skipBlurRef.current = false; return } commitEdit() }}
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
