/**
 * #252 / #253 — "new group" modal. #256 adds external CLI agents.
 *
 * A group is a membership list, so the only real decision is WHO is in it: the
 * bots, plus any local CLI agent the user picks. The human is ALWAYS a member
 * (the host seats `user:local` first, `main/bots/groups.ts#localUser`) — the
 * modal says so out loud rather than showing a checkbox nobody may untick.
 *
 * The member floor (2 AGENT members, bots + CLIs) is enforced here AND by the
 * host (`groups:create` / `createWithParticipants`), and the modal states the
 * routing default instead of leaving it to be discovered later: `mention` — a
 * group message only reaches the members the user names, the silent-safe mode.
 *
 * `probeCli` only runs when the CLI section is opened: it shells out to each
 * driver (`--version`), so probing on every mount would pay that on every
 * group creation, including the bot-only ones.
 */
import { useEffect, useState } from 'react'
import { App, Checkbox, Input, Modal, Select, Tag } from 'antd'
import { t } from '../i18n/i18n'
import { MIN_GROUP_MEMBERS, canCreateGroup } from './mentions'
import { BotAvatar } from './BotAvatar'

/** Drivers the renderer offers as a selectable row. Mirrors `CliDriverKind`. */
const CLI_DRIVERS: readonly CliDriverKind[] = ['claude-code', 'codex', 'pi']

function authKey(status: CliProbeResult['authStatus']): string {
  if (status === 'authenticated') return 'groups.cli.auth.ok'
  if (status === 'unauthenticated') return 'groups.cli.auth.missing'
  return 'groups.cli.auth.unknown'
}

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
  const [advanced, setAdvanced] = useState(false)
  const [probes, setProbes] = useState<CliProbeResult[]>([])
  const [probeBusy, setProbeBusy] = useState(false)
  const [pickedCli, setPickedCli] = useState<string[]>([])
  const [cliWorkdir, setCliWorkdir] = useState('')
  const [cliDisplayName, setCliDisplayName] = useState('')
  const [cliPermission, setCliPermission] = useState<CliPermissionMode>('readonly')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!open) return
    setName('')
    setMembers([])
    setAdvanced(false)
    setProbes([])
    setPickedCli([])
    setCliWorkdir('')
    setCliDisplayName('')
    setCliPermission('readonly')
    setBusy(false)
  }, [open])

  const probe = async (): Promise<void> => {
    setProbeBusy(true)
    try {
      const res = (await window.api.groups.probeCli()) as { ok?: boolean; value?: CliProbeResult[]; message?: string }
      if (!res?.ok) {
        message.error(res?.message ?? t(locale, 'groups.cli.probeFailed'))
        setProbes([])
        return
      }
      setProbes(Array.isArray(res.value) ? res.value : [])
    } catch (err) {
      message.error(err instanceof Error ? err.message : t(locale, 'groups.cli.probeFailed'))
    } finally {
      setProbeBusy(false)
    }
  }

  useEffect(() => {
    if (open && advanced && probes.length === 0) void probe()
    // probe on first open of the section only — re-probing is an explicit click
  }, [open, advanced])

  const toggleCli = (driver: string): void =>
    setPickedCli((cur) => (cur.includes(driver) ? cur.filter((d) => d !== driver) : [...cur, driver]))

  // At least TWO agents in total — a one-CLI "group" is just a chat, same floor as bots.
  const cliCount = advanced ? pickedCli.length : 0
  const enough = canCreateGroup(members.length + cliCount)
  const needsWorkdir = cliCount > 0
  const workdir = cliWorkdir.trim()
  const ready = name.trim().length > 0 && enough && (!needsWorkdir || workdir.length > 0)

  const submit = async (): Promise<void> => {
    if (!ready) return
    setBusy(true)
    try {
      const cliMembers = pickedCli.map((driver) => ({
        driver: driver as CliDriverKind,
        workdir,
        ...(cliDisplayName.trim() ? { displayName: cliDisplayName.trim() } : {}),
        permissionMode: cliPermission,
      }))
      const res = cliMembers.length > 0
        ? ((await window.api.groups.createWithParticipants({
            name: name.trim(),
            memberBotIds: members,
            cliMembers,
            routingMode: 'mention' as const,
          })) as { ok?: boolean; value?: GroupRecord; message?: string })
        : ((await window.api.groups.create({
            name: name.trim(),
            memberBotIds: members,
            routingMode: 'mention' as const,
          })) as { ok?: boolean; value?: GroupRecord; message?: string })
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
      <div className="ft-bot-form ft-group-create-form">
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
          {/* #256 — the human seat is automatic and cannot be removed. */}
          <div className="ft-group-picker-row ft-group-picker-row--you" data-group-you="true">
            <span className="ft-group-kind-badge">{t(locale, 'groups.kind.user')}</span>
            <span>{t(locale, 'groups.youIncluded')}</span>
          </div>
          <span className="ft-bot-field-hint" data-min-members={MIN_GROUP_MEMBERS}>
            {t(locale, 'groups.minMembers', { n: MIN_GROUP_MEMBERS })}
          </span>
        </div>

        <div className="ft-bot-field" data-cli-section="true">
          <Checkbox checked={advanced} onChange={(e) => setAdvanced(e.target.checked)}>
            {t(locale, 'groups.cli.add')}
          </Checkbox>
          {advanced ? (
            <div className="ft-group-cli-form">
              <span className="ft-bot-field-label">{t(locale, 'groups.cli.detected')}</span>
              <div className="ft-group-cli-probes">
                {probes.length === 0 && !probeBusy ? (
                  <span className="ft-bot-field-hint">{t(locale, 'groups.cli.none')}</span>
                ) : null}
                {probes.map((probeResult) => (
                  <label
                    key={probeResult.driver}
                    className={`ft-group-cli-probe${probeResult.available ? '' : ' unavailable'}${pickedCli.includes(probeResult.driver) ? ' picked' : ''}`}
                    data-driver={probeResult.driver}
                  >
                    <Checkbox
                      checked={pickedCli.includes(probeResult.driver)}
                      disabled={!probeResult.available}
                      onChange={() => toggleCli(probeResult.driver)}
                    />
                    <span className="ft-group-cli-driver">{probeResult.driver}</span>
                    {probeResult.available ? (
                      <>
                        {probeResult.version ? <Tag>{probeResult.version}</Tag> : null}
                        <Tag>{t(locale, authKey(probeResult.authStatus))}</Tag>
                      </>
                    ) : (
                      <Tag>{t(locale, 'groups.cli.unavailable')}</Tag>
                    )}
                  </label>
                ))}
              </div>
              {needsWorkdir ? (
                <>
                  <label className="ft-bot-field">
                    <span className="ft-bot-field-label">{t(locale, 'groups.cli.workdir')}</span>
                    <Input
                      value={cliWorkdir}
                      onChange={(e) => setCliWorkdir(e.target.value)}
                      placeholder="/Users/me/code/repo"
                    />
                  </label>
                  <label className="ft-bot-field">
                    <span className="ft-bot-field-label">{t(locale, 'groups.cli.displayName')}</span>
                    <Input
                      value={cliDisplayName}
                      maxLength={32}
                      onChange={(e) => setCliDisplayName(e.target.value)}
                      placeholder={pickedCli[0] ?? ''}
                    />
                  </label>
                  <label className="ft-bot-field">
                    <span className="ft-bot-field-label">{t(locale, 'groups.cli.permission')}</span>
                    <Select<CliPermissionMode>
                      value={cliPermission}
                      onChange={setCliPermission}
                      options={[
                        { value: 'readonly', label: t(locale, 'groups.cli.permission.readonly') },
                        { value: 'edit', label: t(locale, 'groups.cli.permission.edit') },
                      ]}
                    />
                  </label>
                </>
              ) : null}
            </div>
          ) : null}
        </div>
        <p className="ft-bot-field-hint">{t(locale, 'groups.routing.note')}</p>
      </div>
    </Modal>
  )
}

export default CreateGroupModal
