import { Button, Collapse, Empty, Tag, Typography } from 'antd'
import { ExpandOutlined, CompressOutlined, CaretRightOutlined, MenuFoldOutlined } from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import type { Artifact } from '../types/session'

const { Text, Paragraph } = Typography

interface OutputPanelProps {
  expanded: boolean
  onToggleExpand: () => void
  onCollapse: () => void
}

export default function OutputPanel({ expanded, onToggleExpand, onCollapse }: OutputPanelProps): JSX.Element {
  const { store } = useSession()
  const { settings } = useSettings()
  const { locale } = settings
  const session = store.sessions.find((s) => s.id === store.activeSessionId)
  const artifacts = session?.artifacts ?? []

  return (
    <div className="ft-output">
      <div className="ft-output-header">
        <div />
        <div style={{ display: 'flex', gap: 4 }}>
          <Button
            type="text"
            size="small"
            icon={<MenuFoldOutlined />}
            onClick={onCollapse}
            title={t(locale, 'output.collapse')}
            aria-label={t(locale, 'output.collapse')}
          />
          <Button
            type="text"
            size="small"
            icon={expanded ? <CompressOutlined /> : <ExpandOutlined />}
            onClick={onToggleExpand}
            title={expanded ? t(locale, 'output.restore') : t(locale, 'output.expand')}
            aria-label={expanded ? t(locale, 'output.restore') : t(locale, 'output.expand')}
          />
        </div>
      </div>
      <div className="ft-output-body">
        {artifacts.length === 0 ? (
          <Empty
            description={t(locale, 'output.empty')}
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            style={{ marginTop: 32 }}
          />
        ) : (
          artifacts.map((a) => <ArtifactItem key={a.id} artifact={a} />)
        )}
      </div>
    </div>
  )
}

function ArtifactItem({ artifact }: { artifact: Artifact }): JSX.Element {
  const detailStr =
    artifact.detail != null
      ? typeof artifact.detail === 'string'
        ? artifact.detail
        : JSON.stringify(artifact.detail, null, 2)
      : ''

  return (
    <Collapse
      size="small"
      ghost
      expandIcon={({ isActive }) => <CaretRightOutlined rotate={isActive ? 90 : 0} />}
      items={[
        {
          key: artifact.id,
          label: (
            <span>
              <Tag
                color={artifact.ok === undefined ? 'default' : artifact.ok ? 'green' : 'red'}
                style={{ marginRight: 4 }}>
                {artifact.ok === undefined ? '···' : artifact.ok ? 'OK' : 'FAIL'}
              </Tag>
              <Text style={{ fontSize: 13 }}>{artifact.title}</Text>
            </span>
          ),
          children: (
            <>
              <Paragraph type="secondary" style={{ marginBottom: 4, fontSize: 12 }}>
                {artifact.summary}
              </Paragraph>
              {detailStr && (
                <pre className="ft-artifact-pre">
                  {detailStr}
                </pre>
              )}
            </>
          )
        }
      ]}
    />
  )
}
