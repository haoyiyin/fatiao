import { useState, useCallback, useEffect } from 'react'
import { Button, List, Empty, Typography, Modal, App, Input, Space } from 'antd'
import {
  DeleteOutlined,
  FolderOpenOutlined,
  GithubOutlined,
} from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'

const { Text } = Typography

interface SkillRow {
  skillId: string
  slug: string
  name: string
  description?: string
}

const api = (): Window['api'] => (window as unknown as Window).api

export default function SkillsPanel(): JSX.Element {
  const { modal, message: msg } = App.useApp()
  const { settings } = useSettings()
  const { locale } = settings
  const [skills, setSkills] = useState<SkillRow[]>([])
  const [loading, setLoading] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [importing, setImporting] = useState(false)
  const [githubModalOpen, setGithubModalOpen] = useState(false)
  const [githubUrl, setGithubUrl] = useState('')
  const [installing, setInstalling] = useState(false)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const res = (await api().skillsList()) as {
        ok: boolean
        value?: SkillRow[]
        message?: string
      }
      if (!res?.ok || !Array.isArray(res.value)) {
        setLoadFailed(true)
        msg.error(res?.message || t(locale, 'skills.loadError'))
        return
      }
      setLoadFailed(false)
      setSkills(res.value)
    } catch {
      setLoadFailed(true)
      msg.error(t(locale, 'skills.loadError'))
    } finally {
      setLoading(false)
    }
  }, [locale])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const handleImportFolder = useCallback(async () => {
    setImporting(true)
    try {
      const res = (await api().skillsImportDir()) as {
        ok: boolean
        value?: SkillRow
        message?: string
        fatiaoCode?: string
      }
      if (res?.ok) {
        msg.success(t(locale, 'skills.importSuccess'))
        await refresh()
        return
      }
      // user cancelled folder dialog — don't toast
      if (res?.fatiaoCode === 'E_CANCELLED') return
      const errMsg = res?.message || ''
      if (/cancelled|取消/i.test(errMsg)) return
      msg.error(res?.message || t(locale, 'skills.importError'))
    } catch {
      msg.error(t(locale, 'skills.importError'))
    } finally {
      setImporting(false)
    }
  }, [locale, refresh])

  const handleInstallGithub = useCallback(async () => {
    if (!githubUrl.trim()) {
      msg.warning(t(locale, 'skills.githubUrlRequired'))
      return
    }
    setInstalling(true)
    try {
      const res = (await api().skillsInstallGithub({ url: githubUrl.trim() })) as {
        ok: boolean
        value?: SkillRow
        message?: string
      }
      if (res?.ok) {
        msg.success(t(locale, 'skills.installSuccess'))
        setGithubModalOpen(false)
        setGithubUrl('')
        await refresh()
        return
      }
      msg.error(res?.message || t(locale, 'skills.installError'))
    } catch {
      msg.error(t(locale, 'skills.installError'))
    } finally {
      setInstalling(false)
    }
  }, [locale, refresh, githubUrl])

  const handleUninstall = useCallback(
    (row: SkillRow) => {
      modal.confirm({
        title: t(locale, 'skills.uninstallConfirm'),
        content: row.name,
        okText: t(locale, 'skills.uninstall'),
        okType: 'danger',
        cancelText: t(locale, 'common.cancel'),
        onOk: async () => {
          try {
            const res = (await api().skillsRemove({ skillId: row.skillId })) as {
              ok: boolean
              value?: { removed: boolean; message?: string }
              message?: string
            }
            if (res?.ok && res.value?.removed === true) {
              msg.success(t(locale, 'skills.uninstallSuccess'))
              await refresh()
              return
            }
            msg.error(
              res?.message || res?.value?.message || t(locale, 'skills.uninstallError'),
            )
          } catch {
            msg.error(t(locale, 'skills.uninstallError'))
          }
        },
      })
    },
    [locale, refresh],
  )

  return (
    <div className="ft-auto-panel">
      <div className="ft-auto-header">
        <Text strong style={{ fontSize: 14, color: 'var(--ft-text-title)' }}>
          {t(locale, 'skills.title')}
        </Text>
        <Space style={{ marginTop: 8 }}>
          <Button
            size="small"
            icon={<FolderOpenOutlined />}
            loading={importing}
            onClick={handleImportFolder}
          >
            {t(locale, 'skills.importFolder')}
          </Button>
          <Button
            size="small"
            icon={<GithubOutlined />}
            loading={installing}
            onClick={() => setGithubModalOpen(true)}
          >
            {t(locale, 'skills.installGithub')}
          </Button>
        </Space>
      </div>

      {loadFailed && skills.length === 0 && !loading ? (
        <Empty description={t(locale, 'skills.loadError')} style={{ marginTop: 40 }} />
      ) : skills.length === 0 && !loading ? (
        <Empty description={t(locale, 'skills.empty')} style={{ marginTop: 40 }} />
      ) : (
        <List
          loading={loading}
          dataSource={skills}
          renderItem={(row) => (
            <List.Item
              actions={[
                <Button
                  key="uninstall"
                  size="small"
                  danger
                  icon={<DeleteOutlined />}
                  aria-label={`${t(locale, 'skills.uninstall')} ${row.name}`}
                  onClick={() => handleUninstall(row)}
                >
                  {t(locale, 'skills.uninstall')}
                </Button>,
              ]}
            >
              <List.Item.Meta
                title={<Text strong>{row.name}</Text>}
                description={row.description || row.slug}
              />
            </List.Item>
          )}
        />
      )}

      <Modal
        title={t(locale, 'skills.githubModalTitle')}
        open={githubModalOpen}
        onOk={handleInstallGithub}
        onCancel={() => {
          setGithubModalOpen(false)
          setGithubUrl('')
        }}
        okText={t(locale, 'common.save')}
        cancelText={t(locale, 'common.cancel')}
        confirmLoading={installing}
      >
        <Input
          placeholder={t(locale, 'skills.githubUrlPlaceholder')}
          value={githubUrl}
          onChange={(e) => setGithubUrl(e.target.value)}
          onPressEnter={handleInstallGithub}
        />
      </Modal>
    </div>
  )
}
