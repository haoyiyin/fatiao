import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react'
import { Button, Collapse, Empty, Modal, Segmented, Tag, Tooltip, Typography } from 'antd'
import { ExpandOutlined, CompressOutlined, CaretRightOutlined, MenuFoldOutlined, PlayCircleOutlined, PauseCircleOutlined } from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import type { AppLocale } from '../i18n/i18n'
import type { NodeRunStatus, WorkflowEvent, WorkflowLogEntry } from '../types/workflow'
import type { Artifact } from '../types/session'
import FlowEditor from './FlowEditor'
import ArtifactView from './ArtifactView'
import ArtifactEditorShell from './editors/ArtifactEditorShell'
import { getFormatIcon } from './FormatGlyph'

const { Text } = Typography

interface OutputPanelProps {
  expanded: boolean
  onToggleExpand: () => void
  onCollapse: () => void
  /** Library/preview: bind to this workflow id. When set, ignore session-derived workflowId for load/run/log filter. */
  overrideWorkflowId?: string | null
}

function applyWorkflowEvent(
  evt: WorkflowEvent,
  opts: {
    setRunNodeStatus: Dispatch<SetStateAction<Record<string, NodeRunStatus>>>
    setWorkflowLog: Dispatch<SetStateAction<WorkflowLogEntry[]>>
    setWorkflowRunning: Dispatch<SetStateAction<boolean>>
    currentRunIdRef: MutableRefObject<string | null>
    logIdCounterRef: MutableRefObject<number>
    startTsRef: MutableRefObject<Map<string, number>>
  },
): void {
  const {
    setRunNodeStatus,
    setWorkflowLog,
    setWorkflowRunning,
    currentRunIdRef,
    logIdCounterRef,
    startTsRef,
  } = opts

  const pushLog = (entry: WorkflowLogEntry) => {
    setWorkflowLog((prev) => {
      const next = [...prev, entry]
      return next.length > 200 ? next.slice(-200) : next
    })
  }

  switch (evt.kind) {
    case 'node_start':
      if (evt.nodeStatus) {
        setRunNodeStatus({ ...evt.nodeStatus })
      } else if (evt.nodeId) {
        setRunNodeStatus((prev) => ({
          ...prev,
          [evt.nodeId!]: 'running',
        }))
      }
      if (evt.nodeId) {
        startTsRef.current.set(`${evt.runId}:${evt.nodeId}`, evt.ts)
      }
      pushLog({
        id: `log-${++logIdCounterRef.current}`,
        kind: 'node_start',
        ts: evt.ts,
        nodeId: evt.nodeId,
        toolId: evt.toolId,
      })
      break
    case 'node_end': {
      if (evt.nodeStatus) {
        setRunNodeStatus({ ...evt.nodeStatus })
      } else if (evt.nodeId) {
        setRunNodeStatus((prev) => ({
          ...prev,
          [evt.nodeId!]: evt.ok ? 'ok' : 'fail',
        }))
      }
      const key = evt.nodeId ? `${evt.runId}:${evt.nodeId}` : null
      const startTs = key ? startTsRef.current.get(key) : undefined
      if (key) startTsRef.current.delete(key)
      const durationMs = startTs != null ? evt.ts - startTs : undefined
      const dry =
        evt.result != null &&
        typeof evt.result === 'object' &&
        'dry' in evt.result
          ? (evt.result as Record<string, unknown>).dry === true
          : undefined
      pushLog({
        id: `log-${++logIdCounterRef.current}`,
        kind: 'node_end',
        ts: evt.ts,
        nodeId: evt.nodeId,
        toolId: evt.toolId,
        ok: evt.ok,
        message: evt.message,
        result: evt.result,
        durationMs,
        dry,
      })
      break
    }
    case 'workflow_done':
    case 'workflow_cancelled':
    case 'workflow_error':
      if (evt.nodeStatus) setRunNodeStatus({ ...evt.nodeStatus })
      setWorkflowRunning(false)
      currentRunIdRef.current = null
      pushLog({
        id: `log-${++logIdCounterRef.current}`,
        kind: evt.kind,
        ts: evt.ts,
        message: evt.message,
      })
      break
  }
}

export default function OutputPanel({ expanded, onToggleExpand, onCollapse, overrideWorkflowId }: OutputPanelProps): JSX.Element {
  const { store, dispatch } = useSession()
  const { settings } = useSettings()
  const { locale } = settings

  const libraryMode = overrideWorkflowId !== undefined
  const session = libraryMode ? undefined : store.sessions.find((s) => s.id === store.activeSessionId)
  const workflowId = libraryMode ? (overrideWorkflowId ?? null) : (session?.workflowId ?? null)
  const sessionIdForIpc = libraryMode ? null : store.activeSessionId

  const [workflowRunning, setWorkflowRunning] = useState(false)
  const [runNodeStatus, setRunNodeStatus] = useState<Record<string, NodeRunStatus>>({})
  const [docRunMode, setDocRunMode] = useState<'sandbox' | 'real'>('sandbox')
  const [workflowLog, setWorkflowLog] = useState<WorkflowLogEntry[]>([])
  const currentRunIdRef = useRef<string | null>(null)
  /** Owner keys for live run — filter logs even if user switches session. */
  const ownerSessionIdRef = useRef<string | null>(null)
  const ownerWorkflowIdRef = useRef<string | null>(null)
  const logIdCounterRef = useRef(0)
  const startTsRef = useRef<Map<string, number>>(new Map())

  // Tab state: driven from session ephemeral state (lifted to reducer)
  const activeArtifactId: string | null = libraryMode ? null : (session?.activeArtifactId ?? null)
  const setActiveArtifactId = (id: string | null) => {
    if (libraryMode || !store.activeSessionId) return
    if (id) {
      dispatch({ type: 'ui/selectArtifact', sessionId: store.activeSessionId, artifactId: id })
    } else {
      dispatch({ type: 'ui/closeArtifact', sessionId: store.activeSessionId })
    }
  }

  // Artifacts with format = new-format entries only
  const artifactList: Artifact[] = useMemo(() => {
    if (libraryMode || !session) return []
    return session.artifacts.filter((a) => a.format != null)
  }, [libraryMode, session])

  // Load doc runMode from backend when workflow/session changes
  const loadDocRunMode = useCallback(async () => {
    try {
      const result = (await window.api.workflowGet({
        workflowId: workflowId ?? undefined,
        sessionId: sessionIdForIpc ?? undefined
      })) as { ok: boolean; value?: { runMode?: string } }
      if (result?.ok && result?.value?.runMode) {
        const mode = result.value.runMode
        setDocRunMode(mode === 'sandbox' || mode === 'real' ? mode : (mode === 'dry' ? 'sandbox' : 'sandbox'))
      }
    } catch {
      // ignore — main may not support workflowGet yet
    }
  }, [workflowId, sessionIdForIpc])

  useEffect(() => {
    if (workflowId || sessionIdForIpc) {
      loadDocRunMode()
    }
  }, [loadDocRunMode])

  // Reload runMode on remote workflow changes
  useEffect(() => {
    const unsub = window.api.onWorkflowChanged((payload) => {
      const p = payload as { workflowId?: string; sessionId?: string }
      if (p.workflowId === workflowId || (sessionIdForIpc && p.sessionId === sessionIdForIpc)) {
        loadDocRunMode()
      }
    })
    return () => { unsub() }
  }, [workflowId, sessionIdForIpc, loadDocRunMode])

  useEffect(() => {
    const unsub = window.api.onWorkflowLog((payload) => {
      const evt = payload as WorkflowEvent
      // Prefer owner of live run; fall back to active session/workflow
      const ownerSid = ownerSessionIdRef.current
      const ownerWid = ownerWorkflowIdRef.current
      if (ownerSid || ownerWid) {
        if (evt.sessionId && ownerSid && evt.sessionId !== ownerSid) return
        if (!evt.sessionId && ownerWid && evt.workflowId !== ownerWid) return
      } else {
        if (evt.sessionId && sessionIdForIpc && evt.sessionId !== sessionIdForIpc) return
        if (!evt.sessionId && evt.workflowId !== workflowId) return
      }

      applyWorkflowEvent(evt, {
        setRunNodeStatus,
        setWorkflowLog,
        setWorkflowRunning,
        currentRunIdRef,
        logIdCounterRef,
        startTsRef,
      })

      if (
        evt.kind === 'workflow_done' ||
        evt.kind === 'workflow_cancelled' ||
        evt.kind === 'workflow_error'
      ) {
        ownerSessionIdRef.current = null
        ownerWorkflowIdRef.current = null
      }
    })
    return () => {
      unsub()
    }
  }, [sessionIdForIpc, workflowId])

  // Subscribe for reattach / running state
  useEffect(() => {
    if (!workflowId && !sessionIdForIpc) return
    let cancelled = false
    void (async () => {
      try {
        const res = (await window.api.workflowSubscribe({
          workflowId: workflowId ?? undefined,
          sessionId: sessionIdForIpc ?? undefined,
        })) as {
          ok?: boolean
          value?: { status?: string; runId?: string; events?: WorkflowEvent[] }
        }
        if (cancelled || !res?.ok || !res.value) return
        const { status, runId, events = [] } = res.value
        if (status === 'running' && runId) {
          currentRunIdRef.current = runId
          ownerSessionIdRef.current = sessionIdForIpc ?? null
          ownerWorkflowIdRef.current = workflowId
          setWorkflowRunning(true)
          // replay ring buffer into log/status (fresh panel)
          setWorkflowLog([])
          setRunNodeStatus({})
          startTsRef.current.clear()
          for (const evt of events) {
            applyWorkflowEvent(evt, {
              setRunNodeStatus,
              setWorkflowLog,
              setWorkflowRunning,
              currentRunIdRef,
              logIdCounterRef,
              startTsRef,
            })
          }
        } else if (status !== 'running') {
          // only clear if we think this panel owns a stuck run for this session
          if (
            currentRunIdRef.current &&
            (ownerSessionIdRef.current === sessionIdForIpc ||
              ownerWorkflowIdRef.current === workflowId)
          ) {
            setWorkflowRunning(false)
            currentRunIdRef.current = null
            ownerSessionIdRef.current = null
            ownerWorkflowIdRef.current = null
          }
        }
      } catch {
        // ignore subscribe errors
      }
    })()
    return () => {
      cancelled = true
    }
  }, [workflowId, sessionIdForIpc])

  const handleWorkflowId = useCallback((id: string) => {
    if (libraryMode) return // no-op: library panel owns the workflow binding
    if (session?.id) {
      dispatch({ type: 'session/setWorkflowId', sessionId: session.id, workflowId: id })
    }
  }, [libraryMode, session?.id, dispatch])

  const handleRun = useCallback(async () => {
    if (workflowRunning) {
      // Stop — keep button as Stop until terminal event (or cancel ack)
      try {
        const res = (await window.api.workflowCancel({
          workflowId: ownerWorkflowIdRef.current ?? workflowId ?? undefined,
          sessionId: ownerSessionIdRef.current ?? sessionIdForIpc ?? undefined,
          runId: currentRunIdRef.current ?? undefined,
        })) as { ok?: boolean; value?: { cancelled?: boolean; alreadyIdle?: boolean } }
        if (res?.ok && res.value?.alreadyIdle) {
          setWorkflowRunning(false)
          currentRunIdRef.current = null
          ownerSessionIdRef.current = null
          ownerWorkflowIdRef.current = null
        }
        // cancelled:true → wait for workflow_cancelled event to clear UI
      } catch {
        setWorkflowRunning(false)
        currentRunIdRef.current = null
        ownerSessionIdRef.current = null
        ownerWorkflowIdRef.current = null
      }
      return
    }

    // Code-node consent: preflight check before running.
    let codeNodeApproved = true // default: no code nodes, or already approved
    try {
      const docResult = (await window.api.workflowGet({
        workflowId: workflowId ?? undefined,
        sessionId: sessionIdForIpc ?? undefined,
      })) as {
        ok?: boolean
        value?: { nodes?: { type: string }[]; codeApproval?: { status: string } }
      }
      if (docResult?.ok && docResult.value) {
        const doc = docResult.value
        const hasCodeNode = (doc.nodes ?? []).some((n) => n.type === 'code')
        const approved = doc.codeApproval?.status === 'approved'
        if (hasCodeNode && !approved) {
          codeNodeApproved = await new Promise<boolean>((resolve) => {
            Modal.confirm({
              title: t(locale, 'workflow.codeNodeConfirm.title'),
              icon: null,
              content: t(locale, 'workflow.codeNodeConfirm.desc'),
              okText: t(locale, 'workflow.codeNodeConfirm.ok'),
              cancelText: t(locale, 'workflow.codeNodeConfirm.cancel'),
              okType: 'danger',
              onOk: async () => {
                try {
                  await window.api.workflowApproveCodeNodes({
                    workflowId: workflowId ?? undefined,
                    sessionId: sessionIdForIpc ?? undefined,
                  })
                } catch {
                  // approval failed silently; run gate in main will still block
                }
                resolve(true)
              },
              onCancel: () => {
                resolve(false)
              },
            })
          })
        }
      }
    } catch {
      // preflight failed — let main-side gate handle it
    }
    if (!codeNodeApproved) return

    // Run — clear previous status & log
    setRunNodeStatus({})
    setWorkflowLog([])
    startTsRef.current.clear()
    try {
      const res = (await window.api.workflowRun({
        workflowId: workflowId ?? undefined,
        sessionId: sessionIdForIpc ?? undefined,
        mode: docRunMode,
      })) as {
        ok?: boolean
        message?: string
        value?: { runId?: string; workflowId?: string }
        runId?: string
      }
      // IPC envelope: { ok, value: { runId } } (legacy flat runId tolerated)
      const runId = res?.value?.runId ?? res?.runId
      if (!res?.ok || !runId) {
        setWorkflowRunning(false)
        return
      }
      currentRunIdRef.current = runId
      ownerSessionIdRef.current = sessionIdForIpc ?? null
      ownerWorkflowIdRef.current = res.value?.workflowId ?? workflowId
      setWorkflowRunning(true)
    } catch {
      setWorkflowRunning(false)
    }
  }, [workflowRunning, workflowId, sessionIdForIpc, docRunMode, locale])

  const handleRunModeChange = useCallback(async (val: 'sandbox' | 'real') => {
    setDocRunMode(val)
    // UI-only when no session/workflow; main refuses setRunMode seed of empty graph.
    if (!workflowId && !sessionIdForIpc) return
    try {
      await window.api.workflowApply({
        workflowId: workflowId ?? undefined,
        sessionId: sessionIdForIpc ?? undefined,
        mode: 'patch',
        ops: [{ op: 'setRunMode', runMode: val }]
      })
    } catch {
      // persist best-effort
    }
  }, [workflowId, sessionIdForIpc])

  // Build per-node last result map from workflowLog
  const nodeResults = useMemo(() => {
    const map: Record<string, { ok?: boolean; message?: string; result?: unknown; dry?: boolean }> = {}
    for (const entry of workflowLog) {
      if (entry.kind === 'node_end' && entry.nodeId) {
        map[entry.nodeId] = {
          ok: entry.ok,
          message: entry.message,
          result: entry.result,
          dry: entry.dry
        }
      }
    }
    return map
  }, [workflowLog])

  const canRun = libraryMode ? !!overrideWorkflowId : !!(workflowId || store.activeSessionId)

  const showWorkflowTab = !libraryMode && (!!workflowId || !!store.activeSessionId)
  const activeTab = activeArtifactId ?? 'workflow'
  // tab 栏 = 已打开（openedArtifactIds）的产物；关闭即消失
  const openedTabs = artifactList.filter((a) => (session?.openedArtifactIds ?? []).includes(a.id))
  const showTabs = !libraryMode && (showWorkflowTab || openedTabs.length > 0)

  return (
    <div className="ft-output">
      <div className="ft-output-header">
        <div className="ft-output-header-left">
          {activeTab === 'workflow' && (
            <>
              <Button
                type="text"
                size="small"
                disabled={!canRun}
                icon={workflowRunning ? <PauseCircleOutlined /> : <PlayCircleOutlined />}
                onClick={handleRun}
                title={t(locale, workflowRunning ? 'output.workflowStop' : 'output.workflowRun')}
                aria-label={t(locale, workflowRunning ? 'output.workflowStop' : 'output.workflowRun')}
              />
              {workflowId || (!libraryMode && store.activeSessionId) ? (
                <Segmented
                  size="small"
                  value={docRunMode}
                  onChange={(val) => handleRunModeChange(val as 'sandbox' | 'real')}
                  disabled={workflowRunning}
                  options={[
                    { label: <Tooltip title={t(locale, 'output.runModeSandboxTip')}><span>{t(locale, 'output.runModeSandbox')}</span></Tooltip>, value: 'sandbox' },
                    { label: <Tooltip title={t(locale, 'output.runModeSystemTip')}><span>{t(locale, 'output.runModeSystem')}</span></Tooltip>, value: 'real' }
                  ]}
                />
              ) : null}
            </>
          )}
        </div>
        <div className="ft-output-header-right">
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
      {showTabs && (
        <div className="ft-output-tab-bar">
          <button
            className={`ft-output-tab${activeTab === 'workflow' ? ' ft-output-tab-active' : ''}`}
            onClick={() => setActiveArtifactId(null)}
          >
            <span className="ft-output-tab-label">{t(locale, 'output.tabWorkflow')}</span>
          </button>
          {openedTabs.map((a) => (
            <button
              key={a.id}
              className={`ft-output-tab${activeTab === a.id ? ' ft-output-tab-active' : ''}`}
              onClick={() => setActiveArtifactId(a.id)}
            >
              <span className="ft-output-tab-icon">{getFormatIcon(a.format)}</span>
              <span className="ft-output-tab-label">{a.title}</span>
              <span
                className="ft-output-tab-close"
                role="button"
                title={t(locale, 'output.tabArtifactClose')}
                aria-label={t(locale, 'output.tabArtifactClose')}
                onClick={(e) => {
                  e.stopPropagation()
                  dispatch({
                    type: 'ui/closeArtifact',
                    sessionId: store.activeSessionId as string,
                    artifactId: a.id,
                  })
                }}
              >
                ×
              </span>
            </button>
          ))}
        </div>
      )}
      <div className="ft-output-body">
        {activeTab === 'workflow' ? (
          showWorkflowTab ? (
            <>
              <div style={{ flex: 1, minHeight: 0, position: 'relative' }}>
                <FlowEditor
                  workflowId={workflowId}
                  sessionId={sessionIdForIpc}
                  onWorkflowId={handleWorkflowId}
                  nodeStatus={runNodeStatus}
                  running={workflowRunning}
                  nodeResults={nodeResults}
                />
              </div>
              <Collapse
                size="small"
                ghost
                style={{ flexShrink: 0, maxHeight: '30%', overflow: 'auto' }}
                items={[
                  {
                    key: 'runlog',
                    label: (
                      <span>
                        {t(locale, 'output.workflowLog')}
                        {workflowRunning && (
                          <Tag color="processing" style={{ marginLeft: 8, fontSize: 10 }}>
                            {t(locale, 'chat.running')}
                          </Tag>
                        )}
                        {workflowLog.length > 0 && (
                          <Text type="secondary" style={{ marginLeft: 8, fontSize: 11 }}>
                            {workflowLog.length}
                          </Text>
                        )}
                      </span>
                    ),
                    children:
                      workflowLog.length === 0 ? (
                        <Text type="secondary" style={{ fontSize: 12 }}>
                          {t(locale, 'output.logEmpty')}
                        </Text>
                      ) : (
                        workflowLog.map((entry) => (
                          <LogEntryItem key={entry.id} entry={entry} locale={locale} />
                        ))
                      ),
                  },
                ]}
              />
            </>
          ) : (
            <Empty
              description={t(locale, 'output.empty')}
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              style={{ marginTop: 32 }}
            />
          )
        ) : (
          <ArtifactEditorShell
            artifactId={activeArtifactId!}
            editable={artifactList.find((a) => a.id === activeArtifactId)?.editable !== false}
          />
        )}
      </div>
    </div>
  )
}

function LogEntryItem({ entry, locale }: { entry: WorkflowLogEntry; locale: AppLocale }): JSX.Element {
  const detailStr =
    entry.result != null
      ? typeof entry.result === 'string'
        ? entry.result
        : JSON.stringify(entry.result, null, 2)
      : ''

  const statusLabel = (() => {
    switch (entry.kind) {
      case 'node_start':
        return t(locale, 'output.logNodeStart')
      case 'node_end':
        if (entry.dry) return t(locale, 'output.logNodeDry')
        return entry.ok ? t(locale, 'output.logNodeOk') : t(locale, 'output.logNodeFail')
      case 'workflow_done':
        return t(locale, 'output.logWorkflowDone')
      case 'workflow_error':
        return t(locale, 'output.logWorkflowError')
      case 'workflow_cancelled':
        return t(locale, 'output.logWorkflowCancelled')
    }
  })()

  const statusColor = (() => {
    switch (entry.kind) {
      case 'node_start':
        return 'blue'
      case 'node_end':
        if (entry.dry) return 'orange'
        return entry.ok ? 'green' : 'red'
      case 'workflow_done':
        return 'green'
      case 'workflow_error':
        return 'red'
      case 'workflow_cancelled':
        return 'default'
    }
  })()

  const durationStr =
    entry.durationMs != null
      ? entry.durationMs >= 1000
        ? `${(entry.durationMs / 1000).toFixed(1)}s`
        : `${entry.durationMs}ms`
      : undefined

  return (
    <Collapse
      size="small"
      ghost
      expandIcon={({ isActive }) => <CaretRightOutlined rotate={isActive ? 90 : 0} />}
      items={[
        {
          key: entry.id,
          label: (
            <span className="ft-log-row">
              <Tag color={statusColor} style={{ marginRight: 4 }}>
                {statusLabel}
              </Tag>
              {entry.nodeId && (
                <Text code style={{ fontSize: 11, marginRight: 4 }}>
                  {entry.nodeId}
                </Text>
              )}
              {entry.toolId && (
                <Tag style={{ fontSize: 10, marginRight: 4 }}>{entry.toolId}</Tag>
              )}
              {durationStr && (
                <Text type="secondary" style={{ fontSize: 11, marginRight: 4 }}>
                  {durationStr}
                </Text>
              )}
              {entry.message && (
                <Text style={{ fontSize: 12 }}>{entry.message}</Text>
              )}
            </span>
          ),
          children: detailStr ? (
            <pre className="ft-artifact-pre">{detailStr}</pre>
          ) : (
            <Text type="secondary" style={{ fontSize: 12 }}>
              {t(locale, 'output.logNoResult')}
            </Text>
          )
        }
      ]}
    />
  )
}

