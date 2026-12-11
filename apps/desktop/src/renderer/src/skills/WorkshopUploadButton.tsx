import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import { pickLocalizedText } from '../i18n/localizedText'
import { App, Alert, Button, Form, Input, Modal, Select, Typography } from 'antd'
import { CloudUploadOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'

const { Text } = Typography
const { TextArea } = Input

type Kind = 'skill' | 'plugin' | 'bot'

export type WorkshopUploadButtonProps = {
  kind: Kind
  items: { slug: string; name: string; nameEn?: string; description?: string; descriptionEn?: string }[]
  onUploaded?: () => void
  onNeedAgreement?: (url: string) => void
  open?: boolean
  onClose?: () => void
  fixedSlug?: string
  hideTrigger?: boolean
}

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

export default function WorkshopUploadButton(props: WorkshopUploadButtonProps): JSX.Element {
  const { message: msg } = App.useApp()
  const { settings } = useSettings()
  const { locale } = settings

  const [internalOpen, setInternalOpen] = useState(false)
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
  const reEntryLock = useRef(false)

  const open = props.open ?? internalOpen
  const setOpen = props.onClose ? (v: boolean) => { if (!v) props.onClose?.() ; else setInternalOpen(true) } : setInternalOpen

  const selected = useMemo(
    () => props.items.find((it) => it.slug === slug),
    [props.items, slug],
  )

  const displayName = (it: typeof props.items[number]) => pickLocalizedText(locale, it.name, it.nameEn)
  const displayDesc = (it: typeof props.items[number]) => pickLocalizedText(locale, it.description, it.descriptionEn)

  const resetFromItem = (item: typeof props.items[number] | undefined) => {
    setSlug(item?.slug)
    setTitle(item ? displayName(item) ?? '' : '')
    setDescription((item ? displayDesc(item) : undefined) ?? '')
    setChangeNote('')
    setVisibility(0)
    setExtraTags('')
    setPreviewPath(undefined)
    setPreviewName(undefined)
  }

  const openModal = () => {
    const firstItem = props.items[0]
    resetFromItem(firstItem)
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
    // Synchronous re-entry lock to prevent double-click
    if (reEntryLock.current) return
    if (!slug) {
      msg.error(t(locale, 'workshop.pickItem'))
      return
    }
    reEntryLock.current = true
    setUploading(true)
    try {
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
      const res = (await doUpload()) as IpcResult
      if (res?.ok) {
        if (res.value.needsToAcceptAgreement) {
          const url = res.value.agreementUrl || 'https://steamcommunity.com/sharedfiles/workshoplegalagreement'
          if (!props.onNeedAgreement) {
            // Only call internal workshopOpenExternal + toast when onNeedAgreement is not provided
            try { await api().workshopOpenExternal({ url }) } catch {}
            msg.warning(`${t(locale, 'workshop.legalAgreement')} ${url}`)
            msg.info(t(locale, 'workshop.agreementHint'))
            msg.info(t(locale, 'workshop.agreementRestartHint'))
          } else {
            props.onNeedAgreement(url)
          }
          setOpen(false)
          return
        }
        msg.success(
          t(locale, res.value.created ? 'workshop.uploadSuccess' : 'workshop.uploadUpdated'),
        )
        props.onUploaded?.()
        setOpen(false)
        return
      }
      if (res?.fatiaoCode === 'E_WORKSHOP_NEEDS_AGREEMENT') {
        const url = res.agreementUrl || 'https://steamcommunity.com/sharedfiles/workshoplegalagreement'
        if (!props.onNeedAgreement) {
          try { await api().workshopOpenExternal({ url }) } catch {}
          msg.warning(`${t(locale, 'workshop.legalAgreement')} ${url}`)
          msg.warning(t(locale, 'workshop.agreementBanner'))
          msg.info(t(locale, 'workshop.agreementHint'))
          msg.info(t(locale, 'workshop.agreementRestartHint'))
        } else {
          props.onNeedAgreement(url)
        }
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
      reEntryLock.current = false
    }
  }

  // Sync controlled mode when opened - use useEffect instead of render-time mutation
  useEffect(() => {
    if (props.open) {
      const target = props.fixedSlug
        ? props.items.find((it) => it.slug === props.fixedSlug)
        : props.items[0]
      if (target) {
        resetFromItem(target)
      } else if (props.fixedSlug) {
        // fixedSlug provided but not found - still set slug to pinned value
        setSlug(props.fixedSlug)
      }
    }
  }, [props.open, props.fixedSlug])

  return (
    <>
      {!props.hideTrigger && (
        <Button
          type="text"
          size="small"
          icon={<CloudUploadOutlined />}
          onClick={openModal}
          title={t(locale, 'workshop.upload')}
          aria-label={t(locale, props.kind === 'bot' ? 'workshop.uploadBot' : 'workshop.upload')}
        />
      )}
      <Modal
        open={open}
        centered
        className="ft-workshop-upload-modal"
        title={t(locale, 'workshop.uploadTitle')}
        okText={uploading ? t(locale, 'workshop.uploading') : t(locale, 'common.confirm')}
        cancelText={t(locale, 'common.cancel')}
        okButtonProps={{ disabled: uploading || !slug, loading: uploading }}
        onOk={() => void handleOk()}
        onCancel={() => setOpen(false)}
        destroyOnClose
      >
        {props.kind === 'bot' && (
          <Alert type="info" showIcon message={t(locale, 'workshop.botPublishNotice')} style={{ marginBottom: 12 }} />
        )}
        <Form layout="vertical" size="small" style={{ marginTop: 8 }}>
          <Form.Item label={t(locale, 'workshop.pickItem')} required>
            <Select
              showSearch
              optionFilterProp="label"
              value={slug}
              onChange={onPickItem}
              options={props.items.map((it) => ({
                value: it.slug,
                label: displayName(it) || it.slug,
              }))}
              placeholder={t(locale, 'workshop.pickItem')}
              notFoundContent={t(locale, 'workshop.noItems')}
              disabled={Boolean(props.fixedSlug)}
            />
          </Form.Item>
          <Form.Item label={t(locale, 'workshop.titleField')}>
            <Input
              maxLength={128}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={(selected ? displayName(selected) : undefined) || selected?.slug}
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
