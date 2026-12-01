/**
 * #252 — "new bot" quick modal.
 *
 * Only the two fields that make a bot a bot are required (`name`, `soul` is
 * optional). `avatar` is picked from the built-in vector presets (#264): the
 * picker is a grid of icons and there is deliberately NO text input, so a raw
 * `preset:*` key never becomes user-visible UI. `defaultModel` is a plain
 * `providerId::modelId` string; `null` (the empty Select) means "follow the
 * host default", which is exactly what the host stores for an omitted value.
 */
import { useEffect, useState } from 'react'
import { App, Input, Modal, Select } from 'antd'
import { t } from '../i18n/i18n'
import { parseModelValue } from '../hooks/useChatModelOptions'
import { BotAvatarPresetPicker, DEFAULT_BOT_AVATAR_PRESET } from './BotAvatar'

export function CreateBotModal({
  open,
  locale,
  modelOptions,
  onCancel,
  onCreated,
}: {
  open: boolean
  locale: string
  modelOptions: readonly { label: string; value: string }[]
  onCancel: () => void
  onCreated: (bot: BotRecord) => void
}): JSX.Element {
  const { message } = App.useApp()
  const [name, setName] = useState('')
  const [soul, setSoul] = useState('')
  const [avatar, setAvatar] = useState(DEFAULT_BOT_AVATAR_PRESET)
  const [model, setModel] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)

  // Re-opening the modal must start clean: a stale name would create the wrong bot.
  useEffect(() => {
    if (!open) return
    setName('')
    setSoul('')
    setAvatar(DEFAULT_BOT_AVATAR_PRESET)
    setModel(undefined)
    setBusy(false)
  }, [open])

  const submit = async (): Promise<void> => {
    const trimmed = name.trim()
    if (!trimmed) return
    setBusy(true)
    try {
      const res = (await window.api.bots.create({
        name: trimmed,
        ...(soul.trim() ? { soul } : {}),
        avatar: avatar.trim() || DEFAULT_BOT_AVATAR_PRESET,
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
          <span className="ft-bot-field-label">{t(locale, 'bot.general.avatar')}</span>
          {/* #264 — pick a built-in icon, nothing to type: no free-text field, so no
              raw `preset:*` token (or URL, or emoji) is ever exposed to the user. */}
          <BotAvatarPresetPicker value={avatar} onSelect={setAvatar} />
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
