/**
 * #252 — "new bot" quick modal.
 *
 * Only `name` is required (`soul` is optional); the avatar defaults to a random
 * unused built-in clay avatar and can be randomized or chosen from the 100-asset
 * grid without blocking creation. `defaultModel` is a plain `providerId::modelId`
 * string; `null` (the empty Select) means "follow the host default", which is
 * exactly what the host stores for an omitted value.
 */
import { useEffect, useState } from 'react'
import { App, Input, Modal, Select } from 'antd'
import { t } from '../i18n/i18n'
import { parseModelValue } from '../hooks/useChatModelOptions'
import { BotAvatarPicker } from './BotAvatarPicker'
import { pickRandomBuiltinAvatar } from './builtinAvatars'

export function CreateBotModal({
  open,
  locale,
  modelOptions,
  bots,
  onCancel,
  onCreated,
}: {
  open: boolean
  locale: string
  modelOptions: readonly { label: string; value: string }[]
  bots?: readonly BotRecord[]
  onCancel: () => void
  onCreated: (bot: BotRecord) => void
}): JSX.Element {
  const { message } = App.useApp()
  const [name, setName] = useState('')
  const [soul, setSoul] = useState('')
  const [model, setModel] = useState<string | undefined>(undefined)
  const [selectedAvatar, setSelectedAvatar] = useState<string>(() => pickRandomBuiltinAvatar())
  const [busy, setBusy] = useState(false)

  // Re-opening the modal must start clean: a stale name would create the wrong bot.
  useEffect(() => {
    if (!open) return
    setName('')
    setSoul('')
    setModel(undefined)
    setBusy(false)
    setSelectedAvatar(pickRandomBuiltinAvatar(bots?.map((b) => b.avatar)))
    // Only re-seed when the modal opens; a live bots refresh must not wipe typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const submit = async (): Promise<void> => {
    const trimmed = name.trim()
    if (!trimmed) return
    setBusy(true)
    try {
      const res = (await window.api.bots.create({
        name: trimmed,
        avatar: selectedAvatar,
        ...(soul.trim() ? { soul } : {}),
        defaultModel: parseModelValue(model ?? '') ?? null,
      })) as { ok?: boolean; value?: BotRecord; message?: string }
      if (!res?.ok || !res.value) {
        message.error(res?.message ?? t(locale, 'bot.create.failed'))
        return
      }
      onCreated(res.value)
    } catch (err) {
      message.error(err instanceof Error ? err.message : t(locale, 'bot.create.failed'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open={open}
      title={t(locale, 'bot.create.title')}
      okText={t(locale, 'bot.create.submit')}
      cancelText={t(locale, 'common.cancel')}
      confirmLoading={busy}
      okButtonProps={{ disabled: name.trim().length === 0 }}
      onCancel={onCancel}
      onOk={() => void submit()}
      destroyOnHidden
    >
      <div className="ft-bot-form">
        <label className="ft-bot-field">
          <span className="ft-bot-field-label">{t(locale, 'bot.general.name')}</span>
          <Input
            value={name}
            maxLength={64}
            onChange={(e) => setName(e.target.value)}
            placeholder={t(locale, 'bot.create.name')}
            autoFocus
          />
        </label>

        <div className="ft-bot-field">
          <span className="ft-bot-field-label">{t(locale, 'bot.create.avatar')}</span>
          <BotAvatarPicker
            value={selectedAvatar}
            botName={name.trim()}
            locale={locale}
            usedAvatars={bots?.map((b) => b.avatar)}
            onChange={setSelectedAvatar}
          />
        </div>

        <label className="ft-bot-field">
          <span className="ft-bot-field-label">{t(locale, 'bot.general.soul')}</span>
          <Input.TextArea
            value={soul}
            onChange={(e) => setSoul(e.target.value)}
            placeholder={t(locale, 'bot.create.soul')}
            autoSize={{ minRows: 3, maxRows: 8 }}
          />
        </label>
        <label className="ft-bot-field">
          <span className="ft-bot-field-label">{t(locale, 'bot.general.model')}</span>
          <Select
            allowClear
            style={{ width: '100%' }}
            value={model}
            onChange={(v) => setModel(v)}
            options={modelOptions.map((o) => ({ label: o.label, value: o.value }))}
            placeholder={t(locale, 'bot.create.model')}
          />
        </label>
      </div>
    </Modal>
  )
}

export default CreateBotModal
