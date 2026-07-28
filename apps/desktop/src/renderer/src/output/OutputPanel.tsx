import { Button, Collapse, Empty, Tag, Typography } from 'antd'
import { ExpandOutlined, CompressOutlined, CaretRightOutlined } from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import type { Artifact } from '../types/session'

const { Text, Paragraph } = Typography

interface OutputPanelProps {
  expanded: boolean
  onToggleExpand: () => void
}

export default function OutputPanel({ expanded, onToggleExpand }: OutputPanelProps): JSX.Element {
  const { store } = useSession()
  const session = store.sessions.find((s) => s.id === store.activeSessionId)
  const artifacts = session?.artifacts ?? []

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          padding: '6px 12px',
          borderBottom: '1px solid #f0f0f0',
          flexShrink: 0
        }}>
        <Text strong>产出</Text>
        <Button
          type="text"
          size="small"
          icon={expanded ? <CompressOutlined /> : <ExpandOutlined />}
          onClick={onToggleExpand}>
          {expanded ? '还原' : '展开'}
        </Button>
      </div>
      <div style={{ flex: 1, overflow: 'auto', padding: 4 }}>
        {artifacts.length === 0 ? (
          <Empty
            description="暂无产出，执行任务后显示工具结果"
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
                <pre
                  style={{
                    fontSize: 11,
                    background: '#fafafa',
                    padding: 6,
                    borderRadius: 4,
                    maxHeight: 200,
                    overflow: 'auto',
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-all',
                    margin: 0
                  }}>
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
