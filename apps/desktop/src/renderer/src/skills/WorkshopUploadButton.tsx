import { useMemo, useRef, useState, type ChangeEvent } from 'react'
import { App, Button, Form, Input, Modal, Select, Typography } from 'antd'
import { CloudUploadOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { useSession } from '../state/SessionContext'
import { t } from '../i18n/i18n'

const { Text } = Typography
const { TextArea } = Input

type Kind = 'skill' | 'plugin'

type Item = { slug: string; name: string; description?: string }

type IpcResult =
  | {
      ok: true
      value: {
        itemId: string
        created: boolean
        needsToAcceptAgreement?: boolean
        agreementUrl?: string
      }
    }
  | { ok: false; message?: string; fatiaoCode?: string; agreementUrl?: string }

const api = (): Window['api'] => (window as unknown as Window).api

export default function WorkshopUploadButton(props: {
  kind: Kind
  items: Item[]
  onUploaded?: () => void
  onNeedAgreement?: (url: string) => void
}): JSX.Element {
  const { message: msg } = App.useApp()
  const { settings } = useSettings()
  const { locale } = settings
  const { store, dispatch } = useSession()

  const openAgreementInBrowser = async (url: string): Promise<boolean> => {
    let sid = store.activeSessionId
    if (!sid) {
      const genUuid = (): string => {
        if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID()
        return `${Date.now()}-${Math.random()}`
      }
      const sid0 = genUuid()
      dispatch({ type: 'session/create', sessionId: sid0 })
      sid = sid0
    }
    const created = await api().browser.create({ url })
    if (!created.ok || !created.value?.tabId) return false
    dispatch({
      type: 'ui/openBrowserTab',
      sessionId: sid,
      tab: {
        id: created.value.tabId,
        title: created.value.state?.title ?? '',
        url: created.value.state?.url ?? url,
      },
    })
    return true
  }
  const [open, setOpen] = useState(false)
  const [slug, setSlug] = useState<string>()
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [changeNote, setChangeNote] = useState('')
  const [visibility, setVisibility] = useState<0 | 1 | 2>(0)
  const [extraTags, setExtraTags] = useState('')
  const [previewPath, setPreviewPath] = useState<string>()
  const [previewName, setPreviewName] = useState<string>()
  const [uploading, setUploading] = useState(false)
  const previewInput = useRef<HTMLInputElement>(null)

  const selected = useMemo(
    () => props.items.find((it) => it.slug === slug),
    [props.items, slug],
  )

  const resetFromItem = (item: Item | undefined) => {
    setSlug(item?.slug)
    setTitle(item?.name ?? '')
    setDescription(item?.description ?? '')
    setChangeNote('')
    setVisibility(0)
    setExtraTags('')
    setPreviewPath(undefined)
    setPreviewName(undefined)
  }

  const openModal = () => {
    resetFromItem(props.items[0])
    setOpen(true)
  }

  const onPickItem = (next: string) => {
    resetFromItem(props.items.find((it) => it.slug === next))
  }

  const onPickPreview = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    const path = api().getPathForFile(file)
    if (!path) {
      msg.error(t(locale, 'workshop.previewInvalid'))
      return
    }
    setPreviewPath(path)
    setPreviewName(file.name)
  }

  const handleOk = async () => {
    if (!slug) {
      msg.error(t(locale, 'workshop.pickItem'))
      return
    }
    setUploading(true)
    const buildPayload = () => {
      const extras = extraTags
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean)
      return {
        kind: props.kind,
        slug,
        title: title.trim() || undefined,
        description,
        changeNote: changeNote.trim() || undefined,
        visibility,
        previewPath,
        extraTags: extras.length ? extras : undefined,
      } as const
    }
    const doUpload = () => api().workshopUpload(buildPayload()) as Promise<IpcResult>
    try {
      const res = (await doUpload()) as IpcResult
      if (res?.ok) {
        if (res.value.needsToAcceptAgreement) {
          const url = res.value.agreementUrl || 'https://steamcommunity.com/sharedfiles/workshoplegalagreement'
          props.onNeedAgreement?.(url)
          try {
            await openAgreementInBrowser(url)
          } catch {
            // open failed — fall through to retry messaging below
          }
          // one-shot silent retry ~8s after agreement tab opened
          await new Promise((r) => setTimeout(r, 8000))
          try {
            const retry = (await doUpload()) as IpcResult
            if (retry?.ok && !retry.value.needsToAcceptAgreement) {
              msg.success(
                t(locale, retry.value.created ? 'workshop.uploadSuccess' : 'workshop.uploadUpdated'),
              )
              props.onUploaded?.()
              setOpen(false)
              return
            }
            if (
              (retry?.ok && retry.value.needsToAcceptAgreement) ||
              (retry as { fatiaoCode?: string })?.fatiaoCode === 'E_WORKSHOP_NEEDS_AGREEMENT'
            ) {
              const rUrl =
                (retry as { agreementUrl?: string })?.agreementUrl ||
                (retry as { value?: { agreementUrl?: string } })?.value?.agreementUrl ||
                url
              msg.warning(`${t(locale, 'workshop.legalAgreement')} ${rUrl}`)
              // keep existing agreement messaging
              if ((retry as { fatiaoCode?: string })?.fatiaoCode === 'E_WORKSHOP_NEEDS_AGREEMENT') {
                msg.warning(t(locale, 'workshop.agreementBanner'))
              }
              msg.info(t(locale, 'workshop.agreementHint'))
              setOpen(false)
              return
            }
            if (retry?.ok) {
              msg.success(
                t(locale, retry.value.created ? 'workshop.uploadSuccess' : 'workshop.uploadUpdated'),
              )
              props.onUploaded?.()
              setOpen(false)
              return
            }
          } catch {
            // retry threw — fall through to original agreement messaging
          }
          msg.warning(`${t(locale, 'workshop.legalAgreement')} ${url}`)
          msg.info(t(locale, 'workshop.agreementHint'))
        } else {
          msg.success(
            t(locale, res.value.created ? 'workshop.uploadSuccess' : 'workshop.uploadUpdated'),
          )
          props.onUploaded?.()
        }
        setOpen(false)
        return
      }
      if (res?.fatiaoCode === 'E_WORKSHOP_NEEDS_AGREEMENT') {
        const url = res.agreementUrl || 'https://steamcommunity.com/sharedfiles/workshoplegalagreement'
        props.onNeedAgreement?.(url)
        try {
          await openAgreementInBrowser(url)
        } catch {
          // open failed — fall through to retry
        }
        await new Promise((r) => setTimeout(r, 8000))
        try {
          const retry = (await doUpload()) as IpcResult
          if (retry?.ok && !retry.value.needsToAcceptAgreement) {
            msg.success(
              t(locale, retry.value.created ? 'workshop.uploadSuccess' : 'workshop.uploadUpdated'),
            )
            props.onUploaded?.()
            setOpen(false)
            return
          }
          if (
            (retry?.ok && retry.value.needsToAcceptAgreement) ||
            (retry as { fatiaoCode?: string })?.fatiaoCode === 'E_WORKSHOP_NEEDS_AGREEMENT'
          ) {
            const rUrl =
              (retry as { agreementUrl?: string })?.agreementUrl ||
              (retry as { value?: { agreementUrl?: string } })?.value?.agreementUrl ||
              url
            msg.warning(`${t(locale, 'workshop.legalAgreement')} ${rUrl}`)
            msg.warning(t(locale, 'workshop.agreementBanner'))
            msg.info(t(locale, 'workshop.agreementHint'))
            setOpen(false)
            return
          }
          if (retry?.ok) {
            msg.success(
              t(locale, retry.value.created ? 'workshop.uploadSuccess' : 'workshop.uploadUpdated'),
            )
            props.onUploaded?.()
            setOpen(false)
            return
          }
        } catch {
          // retry threw — fall through
        }
        msg.warning(`${t(locale, 'workshop.legalAgreement')} ${url}`)
        msg.warning(t(locale, 'workshop.agreementBanner'))
        msg.info(t(locale, 'workshop.agreementHint'))
        setOpen(false)
        return
      }
      if (res?.fatiaoCode === 'E_STEAM_UNAVAILABLE') {
        msg.error(t(locale, 'workshop.uploadOffline'))
      } else if (res?.fatiaoCode === 'E_STEAM_ARCH_UNSUPPORTED') {
        msg.error(t(locale, 'workshop.uploadArchUnsupported'))
      } else if (res?.fatiaoCode === 'E_STEAM_HELPER_MISSING') {
        msg.error(t(locale, 'workshop.helperMissing'))
      } else if (res?.fatiaoCode === 'E_STEAM_HELPER_CRASHED') {
        msg.error(t(locale, 'workshop.helperCrashed'))
      } else if (res?.fatiaoCode === 'E_WORKSHOP_NOT_OWNER') {
        msg.error(t(locale, 'workshop.notOwner'))
      } else {
        msg.error(res?.message || t(locale, 'workshop.uploadError'))
      }
    } catch {
      msg.error(t(locale, 'workshop.uploadError'))
    } finally {
      setUploading(false)
    }
  }

  return (
    <>
      <Button
        type="text"
        size="small"
        icon={<CloudUploadOutlined />}
        onClick={openModal}
        title={t(locale, 'workshop.upload')}
        aria-label={t(locale, 'workshop.upload')}
      />
      <Modal
        open={open}
        title={t(locale, 'workshop.uploadTitle')}
        okText={uploading ? t(locale, 'workshop.uploading') : t(locale, 'common.confirm')}
        cancelText={t(locale, 'common.cancel')}
        okButtonProps={{ disabled: uploading || !slug, loading: uploading }}
        onOk={() => void handleOk()}
        onCancel={() => setOpen(false)}
        destroyOnClose
      >
        <Form layout="vertical" size="small" style={{ marginTop: 8 }}>
          <Form.Item label={t(locale, 'workshop.pickItem')} required>
            <Select
              showSearch
              optionFilterProp="label"
              value={slug}
              onChange={onPickItem}
              options={props.items.map((it) => ({
                value: it.slug,
                label: it.name || it.slug,
              }))}
              placeholder={t(locale, 'workshop.pickItem')}
              notFoundContent={t(locale, 'workshop.noItems')}
            />
          </Form.Item>
          <Form.Item label={t(locale, 'workshop.titleField')}>
            <Input
              maxLength={128}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={selected?.name || selected?.slug}
            />
          </Form.Item>
          <Form.Item label={t(locale, 'workshop.descField')}>
            <TextArea
              maxLength={8000}
              rows={3}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </Form.Item>
          <Form.Item label={t(locale, 'workshop.changeNote')}>
            <Input
              maxLength={8000}
              value={changeNote}
              onChange={(e) => setChangeNote(e.target.value)}
              placeholder={t(locale, 'workshop.changeNoteHint')}
            />
          </Form.Item>
          <Form.Item label={t(locale, 'workshop.visibility')}>
            <Select
              value={visibility}
              onChange={(v) => setVisibility(v as 0 | 1 | 2)}
              options={[
                { value: 0, label: t(locale, 'workshop.visPublic') },
                { value: 1, label: t(locale, 'workshop.visFriends') },
                { value: 2, label: t(locale, 'workshop.visPrivate') },
              ]}
            />
          </Form.Item>
          <Form.Item label={t(locale, 'workshop.extraTags')}>
            <Input
              value={extraTags}
              onChange={(e) => setExtraTags(e.target.value)}
              placeholder={t(locale, 'workshop.extraTagsHint')}
            />
          </Form.Item>
          <Form.Item label={t(locale, 'workshop.preview')}>
            <input
              ref={previewInput}
              type="file"
              accept=".jpg,.jpeg,.png,.gif,image/jpeg,image/png,image/gif"
              style={{ display: 'none' }}
              onChange={onPickPreview}
            />
            <Button size="small" onClick={() => previewInput.current?.click()}>
              {t(locale, 'workshop.previewPick')}
            </Button>
            {previewName ? (
              <Text type="secondary" style={{ marginLeft: 8, fontSize: 12 }}>
                {previewName}
              </Text>
            ) : null}
          </Form.Item>
        </Form>
      </Modal>
    </>
  )
}
