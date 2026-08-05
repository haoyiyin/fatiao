import { useState } from 'react'
import { Button, Segmented, Splitter } from 'antd'
import { ThunderboltOutlined, ApartmentOutlined, PartitionOutlined } from '@ant-design/icons'
import WorkflowLibraryPanel from './WorkflowLibraryPanel'
import OutputPanel from '../output/OutputPanel'
import AutomationPanel from '../automation/AutomationPanel'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'

type TabKey = 'workflows' | 'automation'

interface Props {
  /** After library selects a live task, switch shell to chat. */
  onNavigateToChat?: () => void
}

export default function WorkflowsPanel({ onNavigateToChat }: Props): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings
  const [tab, setTab] = useState<TabKey>('workflows')
  const [previewId, setPreviewId] = useState<string | null>(null)
  const [outputOpened, setOutputOpened] = useState(false)
  const [outputExpanded, setOutputExpanded] = useState(false)

  const onSelect = (id: string | null) => {
    if (id == null) {
      setOutputOpened(false)
      setOutputExpanded(false)
    }
    setPreviewId(id)
  }

  return (
    <div className="ft-workflows-panel" style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div style={{ padding: '12px 16px 0', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <Segmented
          value={tab}
          onChange={(val) => setTab(val as TabKey)}
          options={[
            { label: t(locale, 'workflows.tabWorkflows'), value: 'workflows', icon: <ApartmentOutlined /> },
            { label: t(locale, 'workflows.tabAutomation'), value: 'automation', icon: <ThunderboltOutlined /> }
          ]}
        />
        {tab === 'workflows' && previewId && !outputOpened && (
          <Button
            size="small"
            icon={<PartitionOutlined />}
            onClick={() => setOutputOpened(true)}
            title={t(locale, 'output.showResults')}
            aria-label={t(locale, 'output.showResults')}
          >
            {t(locale, 'output.showResults')}
          </Button>
        )}
      </div>
      {tab === 'workflows' ? (
        outputOpened && previewId ? (
          <Splitter style={{ flex: 1, minHeight: 0 }}>
            <Splitter.Panel
              size={outputExpanded ? '0%' : '340px'}
              min={outputExpanded ? 0 : 280}
              resizable={!outputExpanded}
            >
              <WorkflowLibraryPanel
                selectedId={previewId}
                onSelect={onSelect}
                onNavigateToChat={onNavigateToChat}
              />
            </Splitter.Panel>
            <Splitter.Panel size={outputExpanded ? '100%' : undefined} min={outputExpanded ? 0 : '30%'}>
              <OutputPanel
                key={previewId}
                expanded={outputExpanded}
                onToggleExpand={() => setOutputExpanded((v) => !v)}
                onCollapse={() => { setOutputOpened(false); setOutputExpanded(false) }}
                overrideWorkflowId={previewId}
              />
            </Splitter.Panel>
          </Splitter>
        ) : (
          <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
            <WorkflowLibraryPanel
              selectedId={previewId}
              onSelect={onSelect}
              onNavigateToChat={onNavigateToChat}
            />
          </div>
        )
      ) : (
        <div style={{ flex: 1, overflow: 'auto' }}>
          <AutomationPanel />
        </div>
      )}
    </div>
  )
}
