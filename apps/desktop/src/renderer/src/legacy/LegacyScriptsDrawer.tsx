import { useEffect, useState, useCallback } from 'react'
import { Drawer, Button, List, Space, Tag, Typography, Tooltip, App as AntdApp } from 'antd'
import {
  PlayCircleOutlined,
  PauseCircleOutlined,
  StopOutlined,
  ThunderboltOutlined,
  AimOutlined,
  PlusOutlined,
  FileTextOutlined
} from '@ant-design/icons'
import { RUNTIME_DIRS, FatiaoErrorMessageZh } from '@fatiao/shared'
import type { FatiaoErrorCodeType } from '@fatiao/shared'

const { Text, Title } = Typography

// ── Types ──
type ApiOk<T> = { ok: true; value: T }
type ApiErr = { ok: false; message: string; fatiaoCode?: unknown }
type ApiResult<T = unknown> = ApiOk<T> | ApiErr

interface LogEntry {
  id: number
  time: string
  text: string
  type: 'info' | 'error' | 'success'
}

let logId = 0

interface LegacyScriptsDrawerProps {
  open: boolean
  onClose: () => void
}

export default function LegacyScriptsDrawer({ open, onClose }: LegacyScriptsDrawerProps): JSX.Element {
  const { message: messageApi } = AntdApp.useApp()

  const [genScripts, setGenScripts] = useState<string[]>([])
  const [cmdScripts, setCmdScripts] = useState<string[]>([])
  const [selGen, setSelGen] = useState<string | null>(null)
  const [selCmd, setSelCmd] = useState<string | null>(null)
  const [genContent, setGenContent] = useState('')
  const [cmdContent, setCmdContent] = useState('')
  const [activeKind, setActiveKind] = useState<'generate' | 'command' | null>(null)
  const [running, setRunning] = useState(false)
  const [log, setLog] = useState<LogEntry[]>([])

  const addLog = useCallback((text: string, type: LogEntry['type'] = 'info') => {
    const now = new Date().toLocaleTimeString()
    setLog((prev) => [...prev.slice(-99), { id: ++logId, time: now, text, type }])
  }, [])

  const resolveError = (result: { ok?: boolean; message?: string; fatiaoCode?: unknown }): string => {
    if (result.fatiaoCode && typeof result.fatiaoCode === 'string' && result.fatiaoCode in FatiaoErrorMessageZh) {
      return FatiaoErrorMessageZh[result.fatiaoCode as FatiaoErrorCodeType]
    }
    return result.message ?? String(result)
  }

  // ── Load scripts ──
  const loadScripts = useCallback(async () => {
    try {
      const [genR, cmdR] = await Promise.all([
        window.api.scriptList('generate') as Promise<ApiResult<string[]>>,
        window.api.scriptList('command') as Promise<ApiResult<string[]>>
      ])
      if (genR.ok) setGenScripts(genR.value)
      else addLog(`读取流程列表失败: ${genR.message}`, 'error')
      if (cmdR.ok) setCmdScripts(cmdR.value)
      else addLog(`读取命令列表失败: ${cmdR.message}`, 'error')
    } catch (e) {
      addLog(`脚本加载异常: ${String(e)}`, 'error')
    }
  }, [addLog])

  // ── Init on open ──
  useEffect(() => {
    if (!open) return
    loadScripts()
    window.api.automationPing().catch(() => addLog('自动化后端不可用', 'error'))
  }, [open, loadScripts, addLog])

  // ── DSL log subscription ──
  useEffect(() => {
    if (!open) return
    const unsub = window.api.onDslLog((msg: string) => addLog(msg, 'info'))
    return unsub
  }, [open, addLog])

  // ── Select script → read content ──
  const selectGen = useCallback(async (name: string) => {
    setSelGen(name)
    setActiveKind('generate')
    try {
      const r = await window.api.scriptRead('generate', name) as ApiResult<string>
      if (r.ok) setGenContent(r.value)
      else { setGenContent(''); addLog(`读取 ${name} 失败: ${r.message}`, 'error') }
    } catch (e) {
      setGenContent('')
      addLog(`读取 ${name} 异常: ${String(e)}`, 'error')
    }
  }, [addLog])

  const selectCmd = useCallback(async (name: string) => {
    setSelCmd(name)
    setActiveKind('command')
    try {
      const r = await window.api.scriptRead('command', name) as ApiResult<string>
      if (r.ok) setCmdContent(r.value)
      else { setCmdContent(''); addLog(`读取 ${name} 失败: ${r.message}`, 'error') }
    } catch (e) {
      setCmdContent('')
      addLog(`读取 ${name} 异常: ${String(e)}`, 'error')
    }
  }, [addLog])

  // ── Create new script ──
  const createScript = useCallback(async (kind: 'generate' | 'command') => {
    const name = prompt('输入脚本文件名（含扩展名）:')
    if (!name) return
    try {
      const r = await window.api.scriptWrite(kind, name, '') as ApiResult
      if (r.ok) {
        addLog(`新建脚本: ${name}`, 'success')
        await loadScripts()
      } else {
        addLog(`新建失败: ${r.message}`, 'error')
      }
    } catch (e) {
      addLog(`新建异常: ${String(e)}`, 'error')
    }
  }, [addLog, loadScripts])

  // ── DSL run/stop/pause ──
  const runDsl = useCallback(async () => {
    if (!activeKind) { messageApi.info('请先选择脚本'); return }
    const name = activeKind === 'generate' ? selGen : selCmd
    if (!name) { messageApi.info('请先选择脚本'); return }
    if (running) return
    setRunning(true)
    addLog(`运行 ${activeKind}/${name}`, 'info')
    try {
      const r = await window.api.dslRun({ kind: activeKind, name }) as ApiResult
      if (r.ok) {
        messageApi.success('脚本执行完成')
        addLog('脚本执行完成', 'success')
      } else {
        messageApi.error(resolveError(r))
        addLog(`执行失败: ${resolveError(r)}`, 'error')
      }
    } catch (e) {
      messageApi.error(String(e))
      addLog(`执行异常: ${String(e)}`, 'error')
    } finally {
      setRunning(false)
    }
  }, [activeKind, selGen, selCmd, running, addLog, messageApi])

  const stopDsl = useCallback(async () => {
    try {
      const r = await window.api.dslStop() as ApiResult
      if (!r.ok) addLog(`停止: ${r.message}`, 'error')
    } catch (e) {
      addLog(`停止异常: ${String(e)}`, 'error')
    }
  }, [addLog])

  const pauseDsl = useCallback(async () => {
    try {
      const r = await window.api.dslPause() as ApiResult
      if (!r.ok) addLog(`暂停: ${r.message}`, 'error')
    } catch (e) {
      addLog(`暂停异常: ${String(e)}`, 'error')
    }
  }, [addLog])

  // ── Automation test ──
  const testAutomation = useCallback(async () => {
    const key = 'automation-test'
    messageApi.loading({ content: '自动化测试中…', key })
    addLog('开始自动化测试: MoveTo(100,100) + LeftClick', 'info')
    const r1 = await window.api.automationMoveTo(100, 100) as ApiResult
    if (!r1.ok) {
      messageApi.error({ content: resolveError(r1), key, duration: 5 })
      addLog(`MoveTo 失败: ${resolveError(r1)}`, 'error')
      return
    }
    const r2 = await window.api.automationLeftClick() as ApiResult
    if (!r2.ok) {
      messageApi.error({ content: resolveError(r2), key, duration: 5 })
      addLog(`LeftClick 失败: ${resolveError(r2)}`, 'error')
      return
    }
    messageApi.success({ content: '✓ MoveTo(100,100) + LeftClick 成功', key, duration: 3 })
    addLog('自动化测试成功', 'success')
  }, [addLog, messageApi])

  // ── Render helpers ──
  const renderScriptList = (
    items: string[],
    selected: string | null,
    onSelect: (name: string) => void,
    emptyHint: string,
    kind: 'generate' | 'command'
  ) => (
    <div className="script-list">
      {items.length === 0 ? (
        <div className="empty-hint">
          <Text type="secondary">{emptyHint}</Text>
          <br />
          <Text type="secondary" style={{ fontSize: 11 }}>
            {'%AppData%\\Fatiao\\' + (kind === 'generate' ? 'Generate' : 'Command')}
          </Text>
        </div>
      ) : (
        <List
          size="small"
          dataSource={items}
          renderItem={(item) => (
            <List.Item
              className={'script-item' + (item === selected ? ' selected' : '')}
              onClick={() => onSelect(item)}
            >
              <FileTextOutlined style={{ marginRight: 6, fontSize: 12 }} />
              {item}
            </List.Item>
          )}
        />
      )}
    </div>
  )

  const renderContent = (content: string, selected: string | null) => {
    if (!selected) {
      return (
        <div className="content-placeholder">
          <Text type="secondary">选择脚本查看内容</Text>
        </div>
      )
    }
    if (!content) {
      return (
        <div className="content-placeholder">
          <Text type="secondary">（空文件）</Text>
        </div>
      )
    }
    const lines = content.split('\n')
    return (
      <div className="content-lines">
        {lines.map((line, i) => (
          <div key={i} className="content-line">
            <span className="line-num">{i + 1}</span>
            <code>{line || '\u00A0'}</code>
          </div>
        ))}
      </div>
    )
  }

  return (
    <Drawer
      open={open}
      onClose={onClose}
      width={680}
      title="脚本"
      styles={{ body: { padding: 0 } }}
      destroyOnClose
    >
      <div className="legacy-drawer-body">
        {/* ── Toolbar ── */}
        <div className="toolbar">
          <Space size="small">
            <Tooltip title="运行 (F5)">
              <Button
                type="primary"
                icon={<PlayCircleOutlined />}
                onClick={runDsl}
                loading={running}
              >
                运行
              </Button>
            </Tooltip>
            <Tooltip title="停止">
              <Button
                danger
                icon={<StopOutlined />}
                onClick={stopDsl}
              >
                停止
              </Button>
            </Tooltip>
            <Tooltip title="暂停">
              <Button
                icon={<PauseCircleOutlined />}
                onClick={pauseDsl}
              >
                暂停
              </Button>
            </Tooltip>
            <Tooltip title="自动化测试 MoveTo(100,100)+Click">
              <Button
                icon={<AimOutlined />}
                onClick={testAutomation}
              >
                测试
              </Button>
            </Tooltip>
          </Space>
          <Space>
            <Tag color="blue">数据根: %AppData%\Fatiao</Tag>
            <Tag color="green">素材: {RUNTIME_DIRS.assets}</Tag>
          </Space>
        </div>

        {/* ── Main area (flow | command side-by-side) ── */}
        <div className="main-area">
          {/* ── Left: 流程 ── */}
          <div className="panel panel-flow">
            <div className="panel-header">
              <Title level={5} className="panel-title">流程</Title>
              <Tooltip title="新建流程脚本">
                <Button
                  size="small"
                  type="text"
                  icon={<PlusOutlined />}
                  onClick={() => createScript('generate')}
                />
              </Tooltip>
            </div>
            {renderScriptList(genScripts, selGen, selectGen, '暂无流程脚本', 'generate')}
            <div className="panel-content">
              {renderContent(genContent, selGen)}
            </div>
          </div>

          {/* ── Right: 快捷命令 ── */}
          <div className="panel panel-command">
            <div className="panel-header">
              <Title level={5} className="panel-title">
                <ThunderboltOutlined /> 快捷命令
              </Title>
              <Tooltip title="新建命令脚本">
                <Button
                  size="small"
                  type="text"
                  icon={<PlusOutlined />}
                  onClick={() => createScript('command')}
                />
              </Tooltip>
            </div>
            {renderScriptList(cmdScripts, selCmd, selectCmd, '暂无命令脚本', 'command')}
            <div className="panel-content">
              {renderContent(cmdContent, selCmd)}
            </div>
          </div>
        </div>

        {/* ── Bottom: log ── */}
        <div className="panel panel-log">
          <div className="panel-header">
            <Title level={5} className="panel-title">运行日志</Title>
          </div>
          <div className="log-lines">
            {log.length === 0 ? (
              <div className="log-placeholder">
                <Text type="secondary">等待操作…</Text>
              </div>
            ) : (
              log.map((entry) => (
                <div key={entry.id} className={'log-line log-' + entry.type}>
                  <span className="log-time">{entry.time}</span>
                  {entry.text}
                </div>
              ))
            )}
          </div>
        </div>

        {/* ── Status bar ── */}
        <div className="status-bar">
          <Text type="secondary" className="status-text">
            发条 v1.0 — 脚本面板（原工具栏已降级至此抽屉）
          </Text>
        </div>
      </div>
    </Drawer>
  )
}
