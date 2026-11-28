/**
 * #252 / #253 — "new group" modal.
 *
 * A group is a membership list over the bots, so the only real decision is WHO is
 * in it. The member floor (2) is enforced here AND by the host
 * (`groups:create`), and the modal states the routing default out loud instead of
 * leaving it to be discovered later: `mention` — a group message only reaches the
 * bots the user names, which is the silent-safe mode.
 */
import { useEffect, useState } from 'react'
import { App, Checkbox, Input, Modal } from 'antd'
import { t } from '../i18n/i18n'
import { MIN_GROUP_MEMBERS, canCreateGroup } from './mentions'
import { BotAvatar } from './BotAvatar'

export function CreateGroupModal({
  open,
  locale,
  bots,
  onCancel,
  onCreated,
}: {
  open: boolean
  locale: string
  bots: readonly BotRecord[]
  onCancel: () => void
  onCreated: (group: GroupRecord) => void
}): JSX.Element {
  const { message } = App.useApp()
  const [name, setName] = useState('')
  const [members, setMembers] = useState<string[]>([])
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!open) return
    setName('')
    setMembers([])
    setBusy(false)
  }, [open])

  const ready = name.trim().length > 0 && canCreateGroup(members.length)

  const submit = async (): Promise<void> => {
    if (!ready) return
    setBusy(true)
    try {
      const res = (await window.api.groups.create({
        name: name.trim(),
        memberBotIds: members,
        routingMode: 'mention',
      })) as { ok?: boolean; value?: GroupRecord; message?: string }
      if (!res?.ok || !res.value) {
        message.error(res?.message ?? t(locale, 'groups.createFailed'))
        return
      }
      onCreated(res.value)
    } catch (err) {
      message.error(err instanceof Error ? err.message : t(locale, 'groups.createFailed'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open={open}
      title={t(locale, 'groups.create.title')}
      okText={t(locale, 'groups.create')}
      cancelText={t(locale, 'common.cancel')}
      confirmLoading={busy}
      okButtonProps={{ disabled: !ready }}
      onCancel={onCancel}
      onOk={() => void submit()}
      destroyOnHidden
    >
      <div className="ft-bot-form">
        <label className="ft-bot-field">
          <span className="ft-bot-field-label">{t(locale, 'groups.name')}</span>
          <Input
            value={name}
            maxLength={64}
            onChange={(e) => setName(e.target.value)}
            placeholder={t(locale, 'groups.name')}
            autoFocus
          />
        </label>
        <div className="ft-bot-field">
          <span className="ft-bot-field-label">{t(locale, 'groups.members')}</span>
          <Checkbox.Group value={members} onChange={(v) => setMembers(v as string[])} style={{ display: 'block' }}>
            <div className="ft-group-picker">
              {bots.map((bot) => (
                <label key={bot.id} className="ft-group-picker-row">
                  <Checkbox value={bot.id} />
                  <BotAvatar bot={bot} size={20} />
                  <span>{bot.name}</span>
                </label>
              ))}
            </div>
          </Checkbox.Group>
          <span className="ft-bot-field-hint" data-min-members={MIN_GROUP_MEMBERS}>
            {t(locale, 'groups.minMembers', { n: MIN_GROUP_MEMBERS })}
          </span>
        </div>
        <p className="ft-bot-field-hint">{t(locale, 'groups.routing.note')}</p>
      </div>
    </Modal>
  )
}

export default CreateGroupModal
