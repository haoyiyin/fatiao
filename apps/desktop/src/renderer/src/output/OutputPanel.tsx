import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Collapse, Empty, Segmented, Tag, Typography } from 'antd'
import { ExpandOutlined, CompressOutlined, CaretRightOutlined, MenuFoldOutlined, PlayCircleOutlined, PauseCircleOutlined } from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import type { Artifact } from '../types/session'
import type { NodeRunStatus, WorkflowEvent } from '../types/workflow'
import FlowEditor from './FlowEditor'

const { Text, Paragraph } = Typography

interface OutputPanelProps {
  expanded: boolean
  onToggleExpand: () => void
  onCollapse: () => void
}

export default function OutputPanel({ expanded, onToggleExpand, onCollapse }: OutputPanelProps): JSX.Element {
  const { store, dispatch } = useSession()
  const { settings } = useSettings()
  const { locale } = settings
  const session = store.sessions.find((s) => s.id === store.activeSessionId)
  const artifacts = session?.artifacts ?? []
  const workflowId = session?.workflowId ?? null

  const [workflowRunning, setWorkflowRunning] = useState(false)
  const [runNodeStatus, setRunNodeStatus] = useState<Record<string, NodeRunStatus>>({})
  const [docRunMode, setDocRunMode] = useState<'dry' | 'real'>('dry')
  const currentRunIdRef = useRef<string | null>(null)

  // Load doc runMode from backend when workflow/session changes
  const loadDocRunMode = useCallback(async () => {
    try {
      const result = (await window.api.workflowGet({
        workflowId: workflowId ?? undefined,
        sessionId: store.activeSessionId ?? undefined
      })) as { ok: boolean; value?: { runMode?: 'dry' | 'real' } }
      if (result?.ok && result?.value?.runMode) {
        setDocRunMode(result.value.runMode)
      }
    } catch {
      // ignore — main may not support workflowGet yet
    }
  }, [workflowId, store.activeSessionId])

  useEffect(() => {
    if (workflowId || store.activeSessionId) {
      loadDocRunMode()
    }
  }, [loadDocRunMode])

  // Reload runMode on remote workflow changes
  useEffect(() => {
    const unsub = window.api.onWorkflowChanged((payload) => {
      const p = payload as { workflowId?: string; sessionId?: string }
      if (p.workflowId === workflowId || p.sessionId === store.activeSessionId) {
        loadDocRunMode()
      }
    })
    return () => { unsub() }
  }, [workflowId, store.activeSessionId, loadDocRunMode])

  useEffect(() => {
    const unsub = window.api.onWorkflowLog((payload) => {
      const evt = payload as WorkflowEvent
      // Only handle events for current session/workflow
      const sessionId = session?.id ?? null
      if (evt.sessionId && evt.sessionId !== store.activeSessionId) return
      if (!evt.sessionId && evt.workflowId !== workflowId) return

      switch (evt.kind) {
        case 'node_start':
        case 'node_end':
          if (evt.nodeStatus) {
            setRunNodeStatus({ ...evt.nodeStatus })
          } else if (evt.nodeId) {
            setRunNodeStatus((prev) => ({
              ...prev,
              [evt.nodeId!]: evt.kind === 'node_start' ? 'running' : evt.ok ? 'ok' : 'fail'
            }))
          }
          break
        case 'workflow_done':
        case 'workflow_cancelled':
        case 'workflow_error':
          if (evt.nodeStatus) setRunNodeStatus({ ...evt.nodeStatus })
          setWorkflowRunning(false)
          currentRunIdRef.current = null
          break
      }
    })
    return () => { unsub() }
  }, [store.activeSessionId, workflowId, session?.id])

  // Subscribe for reattach on mount
  useEffect(() => {
    if (workflowId || store.activeSessionId) {
      window.api.workflowSubscribe({
        workflowId: workflowId ?? undefined,
        sessionId: store.activeSessionId ?? undefined
      }).catch(() => {})
    }
  }, [workflowId, store.activeSessionId])

  const handleWorkflowId = useCallback((id: string) => {
    if (session?.id) {
      dispatch({ type: 'session/setWorkflowId', sessionId: session.id, workflowId: id })
    }
  }, [session?.id, dispatch])

  const handleRun = useCallback(async () => {
    if (workflowRunning) {
      // Stop
      await window.api.workflowCancel({
        workflowId: workflowId ?? undefined,
        sessionId: store.activeSessionId ?? undefined,
        runId: currentRunIdRef.current ?? undefined
      })
      setWorkflowRunning(false)
      currentRunIdRef.current = null
      return
    }
    // Run — clear previous status
    setRunNodeStatus({})
    setWorkflowRunning(true)
    try {
      const res = (await window.api.workflowRun({
        workflowId: workflowId ?? undefined,
        sessionId: store.activeSessionId ?? undefined,
        mode: docRunMode
      })) as { ok: boolean; runId?: string }
      if (res?.runId) {
        currentRunIdRef.current = res.runId
      }
    } catch {
      setWorkflowRunning(false)
    }
  }, [workflowRunning, workflowId, store.activeSessionId, docRunMode])

  const handleRunModeChange = useCallback(async (val: 'dry' | 'real') => {
    setDocRunMode(val)
    try {
      await window.api.workflowApply({
        workflowId: workflowId ?? undefined,
        sessionId: store.activeSessionId ?? undefined,
        mode: 'patch',
        ops: [{ op: 'setRunMode', runMode: val }]
      })
    } catch {
      // persist best-effort
    }
  }, [workflowId, store.activeSessionId])

  const canRun = !!(workflowId || store.activeSessionId)

  return (
    <div className="ft-output">
      <div className="ft-output-header">
        <Button
          type="text"
          size="small"
          disabled={!canRun}
          icon={workflowRunning ? <PauseCircleOutlined /> : <PlayCircleOutlined />}
          onClick={handleRun}
          title={t(locale, workflowRunning ? 'output.workflowStop' : 'output.workflowRun')}
          aria-label={t(locale, workflowRunning ? 'output.workflowStop' : 'output.workflowRun')}
        />
        {workflowId || store.activeSessionId ? (
          <Segmented
            size="small"
            value={docRunMode}
            onChange={(val) => handleRunModeChange(val as 'dry' | 'real')}
            disabled={workflowRunning}
            options={[
              { label: t(locale, 'output.runModeDry'), value: 'dry' },
              { label: t(locale, 'output.runModeReal'), value: 'real' }
            ]}
          />
        ) : null}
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
        {workflowId || store.activeSessionId ? (
          <>
            <div style={{ flex: 1, minHeight: 0, position: 'relative' }}>
              <FlowEditor
                workflowId={workflowId}
                sessionId={store.activeSessionId}
                onWorkflowId={handleWorkflowId}
                nodeStatus={runNodeStatus}
                running={workflowRunning}
              />
            </div>
            {artifacts.length > 0 && (
              <Collapse
                size="small"
                ghost
                style={{ flexShrink: 0, maxHeight: '30%', overflow: 'auto' }}
                items={[
                  {
                    key: 'log',
                    label: t(locale, 'output.workflowLog'),
                    children: artifacts.map((a) => <ArtifactItem key={a.id} artifact={a} />)
                  }
                ]}
              />
            )}
          </>
        ) : artifacts.length === 0 ? (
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
