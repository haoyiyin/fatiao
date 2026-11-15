// McpServersSection.tsx — the MCP management surface inside the Plugins page.
//
// It is a TAB of the existing Plugins surface, not a new top-level sidebar page:
// the sidebar's `plugins` entry already owns "the things the agent can use", and
// a second nav item for a handful of config rows would be worse.
//
// Contract, from lifecycle-report.md §2 (frozen; this file adds no channels):
//   window.api.mcpList()            → { ok, value:{servers,status} } | { ok:false, message, fatiaoCode }
//   window.api.mcpSave({ servers }) → same envelope; writes the COMPLETE list
//   window.api.mcpRefresh()         → same envelope; re-reads agent/mcp.json
//
// Three rules this file exists to keep:
//   1. A FAILED LOAD NEVER BECOMES AN EMPTY LIST. `E_MCP_CONFIG` means the file
//      is on disk and unreadable; saving then would overwrite something the user
//      may not have a copy of. So a failed load leaves the section read-only and
//      shows the main process's message verbatim (it carries the absolute path).
//   2. ENABLING A stdio SERVER ASKS FIRST. `command` is a program that will run
//      on this machine. The modal shows the exact command, args and cwd as TEXT
//      (React escapes them — no dangerouslySetInnerHTML anywhere) and Cancel is
//      the default. Never remembered, no "don't ask again".
//   3. REFRESH NEVER EATS A DRAFT. The editor's draft is its own state; a
//      list/refresh reply only replaces `servers`/`status`. There is no timer and
//      no auto-poll here, so this guards the hand-triggered refresh.
//
// No `node:`/`fs` import: types arrive as `import type` from main (erased), and
// the validation logic lives in ./mcpServers so the selfcheck can run it alone.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, Button, Empty, Input, List, Modal, Space, Tag, Tooltip, Typography, App } from 'antd'
import { DeleteOutlined, EditOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons'
import { t } from '../i18n/i18n'
import {
  commandPreview,
  draftToEntry,
  emptyDraft,
  entriesNeedingConsent,
  entryToDraft,
  fingerprintOf,
  isConfigError,
  isEditable,
  removeEntry,
  setEntryEnabled,
  statusById,
  statusViewFor,
  unwrapMcpResult,
  upsertEntry,
  type DraftErrorCode,
  type McpBridge,
  type McpDraft,
  type McpErr,
  type McpHostStatus,
  type McpServerEntry,
  type StatusView,
} from './mcpServers'

const { Text } = Typography

const bridge = (): McpBridge => (window as unknown as Window).api

type Busy = 'load' | 'refresh' | 'save' | null

interface EditorState {
  /** `null` ⇒ adding; otherwise the id being edited (the id is immutable). */
  originalId: string | null
  draft: McpDraft
  fieldError: DraftErrorCode | null
}

const BLOCK = {
  whiteSpace: 'pre-wrap' as const,
  wordBreak: 'break-all' as const,
  margin: 0,
  padding: '6px 8px',
  background: 'rgba(127,127,127,0.12)',
  borderRadius: 4,
  fontSize: 12,
}

export default function McpServersSection({ locale }: { locale: string }): JSX.Element {
  const { message: msg } = App.useApp()
  const [servers, setServers] = useState<McpServerEntry[]>([])
  const [status, setStatus] = useState<McpHostStatus[]>([])
  /** Set once a list/refresh/save actually answered with a server list. */
  const [loaded, setLoaded] = useState(false)
  const [loadError, setLoadError] = useState<McpErr | null>(null)
  const [busy, setBusy] = useState<Busy>(null)
  const [editor, setEditor] = useState<EditorState | null>(null)
  /** A whole list waiting behind the consent modal (null ⇒ modal closed). */
  const [consent, setConsent] = useState<McpServerEntry[] | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<McpServerEntry | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  // Read-only until a load has SUCCEEDED *and* nothing is currently failing: a
  // list we cannot read right now must not be overwritten from memory.
  const editable = isEditable({ loaded, hasError: loadError !== null })

  /** One place that turns an envelope into state. Never guesses "empty". */
  const apply = useCallback((nextServers: McpServerEntry[], nextStatus: McpHostStatus[]) => {
    setServers(nextServers)
    setStatus(nextStatus)
    setLoaded(true)
    setLoadError(null)
  }, [])

  const load = useCallback(
    async (kind: 'list' | 'refresh') => {
      setBusy(kind === 'list' ? 'load' : 'refresh')
      try {
        const raw = kind === 'list' ? await bridge().mcpList() : await bridge().mcpRefresh()
        const res = unwrapMcpResult(raw)
        if (!mounted.current) return
        if (res.ok) {
          apply(res.value.servers, res.value.status)
          return
        }
        // Deliberately NOT `setServers([])`: a failed read must not look like
        // "no servers configured", or the next save would write an empty file.
        setLoadError(res)
      } catch (err) {
        if (!mounted.current) return
        setLoadError({ ok: false, message: err instanceof Error ? err.message : String(err) })
      } finally {
        if (mounted.current) setBusy(null)
      }
    },
    [apply],
  )

  useEffect(() => {
    void load('list')
  }, [load, reloadKey])

  /** Write the complete list. Rollback is implicit: state changes only on ok. */
  const save = useCallback(
    async (next: McpServerEntry[]): Promise<boolean> => {
      setBusy('save')
      try {
        const raw = await bridge().mcpSave({ servers: next })
        const res = unwrapMcpResult(raw)
        if (!mounted.current) return false
        if (res.ok) {
          apply(res.value.servers, res.value.status)
          msg.success(t(locale, 'plugins.mcp.saved'))
          return true
        }
        msg.error(res.message || t(locale, 'plugins.mcp.saveError'))
        // A write-side config error means the file changed under us: surface it
        // the way a failed read is surfaced, so the user stops retrying blindly.
        if (isConfigError(res)) setLoadError(res)
        return false
      } catch (err) {
        if (mounted.current) {
          msg.error(err instanceof Error ? err.message : t(locale, 'plugins.mcp.saveError'))
        }
        return false
      } finally {
        if (mounted.current) setBusy(null)
      }
    },
    [apply, locale, msg],
  )

  /**
   * Every mutation funnels through here, so the consent gate cannot be skipped.
   * Returns what happened so the editor can decide whether to close: a REFUSED
   * save must leave the user's typing on screen (the round-trip to main is the
   * expensive part; making them retype the form is not).
   */
  const submit = useCallback(
    async (next: McpServerEntry[]): Promise<'saved' | 'failed' | 'consent'> => {
      if (entriesNeedingConsent(next, servers).length > 0) {
        setConsent(next)
        return 'consent'
      }
      return (await save(next)) ? 'saved' : 'failed'
    },
    [save, servers],
  )

  const toggleEnabled = useCallback(
    async (entry: McpServerEntry, enabled: boolean) => {
      await submit(setEntryEnabled(servers, entry.id, enabled))
    },
    [servers, submit],
  )

  const confirmDelete = useCallback(async () => {
    const target = deleteTarget
    setDeleteTarget(null)
    if (!target) return
    // Deleting only ever removes an entry, so it cannot need the stdio modal;
    // going through `submit` anyway keeps a single write path.
    await submit(removeEntry(servers, target.id))
  }, [deleteTarget, servers, submit])

  const openAdd = useCallback(() => {
    setEditor({ originalId: null, draft: emptyDraft(), fieldError: null })
  }, [])

  const openEdit = useCallback((entry: McpServerEntry) => {
    setEditor({ originalId: entry.id, draft: entryToDraft(entry), fieldError: null })
  }, [])

  /**
   * Save from the editor. `enabled` follows the row being edited (an edit keeps
   * its current enabled-ness; a new entry is created DISABLED) — the form has no
   * enabled control, so a half-filled form can never spawn anything.
   */
  const commitEditor = useCallback(async () => {
    if (!editor || !editable) return
    const original = editor.originalId ? servers.find((e) => e.id === editor.originalId) : undefined
    const enabled = original?.enabled ?? false
    const taken = servers.filter((e) => e.id !== editor.originalId).map((e) => e.id)
    const result = draftToEntry(editor.draft, enabled, taken)
    if (!result.ok) {
      setEditor({ ...editor, fieldError: result.code })
      return
    }
    const next = editor.originalId
      ? upsertEntry(removeEntry(servers, editor.originalId), result.entry)
      : upsertEntry(servers, result.entry)
    const outcome = await submit(next)
    // 'consent' closes the editor too: the modal on top is the only decision left.
    setEditor(outcome === 'failed' ? editor : null)
  }, [editable, editor, servers, submit])

  const confirmConsent = useCallback(async () => {
    const pending = consent
    setConsent(null)
    if (pending) await save(pending)
  }, [consent, save])

  const statusMap = useMemo(() => statusById(status), [status])
  const consentTargets = useMemo(
    () => (consent ? entriesNeedingConsent(consent, servers) : []),
    [consent, servers],
  )

  const failed = loadError !== null

  return (
    <div className="ft-auto-panel ft-skills-panel" data-ft-mcp-section="">
      <div className="ft-skills-header">
        <Text strong>{t(locale, 'plugins.mcp.section')}</Text>
        <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Button
            type="text"
            size="small"
            icon={<ReloadOutlined />}
            loading={busy === 'refresh'}
            disabled={busy === 'save'}
            onClick={() => void load('refresh')}
            aria-label={t(locale, 'plugins.mcp.reload')}
            title={t(locale, 'plugins.mcp.reload')}
          >
            {t(locale, 'plugins.mcp.reload')}
          </Button>
          <Button
            type="text"
            size="small"
            icon={<PlusOutlined />}
            disabled={!editable}
            onClick={openAdd}
            aria-label={t(locale, 'plugins.mcp.add')}
            title={t(locale, 'plugins.mcp.add')}
          >
            {t(locale, 'plugins.mcp.add')}
          </Button>
        </span>
      </div>

      <div className="ft-skills-body">
        {failed ? (
          <Alert
            type="error"
            showIcon
            style={{ marginBottom: 12 }}
            message={t(locale, 'plugins.mcp.loadFailed')}
            description={
              <>
                {/* Verbatim: main's message carries the absolute path + the reason.
                    A `pre` keeps a long path readable and stays plain text. */}
                <pre data-ft-mcp-error="" style={BLOCK}>
                  {loadError?.message}
                </pre>
                <div style={{ marginTop: 8 }}>
                  <Text type="secondary">{t(locale, 'plugins.mcp.loadFailedHint')}</Text>
                </div>
              </>
            }
            action={
              <Button size="small" onClick={() => setReloadKey((k) => k + 1)} loading={busy === 'load'}>
                {t(locale, 'plugins.mcp.reload')}
              </Button>
            }
          />
        ) : (
          <Text type="secondary" style={{ display: 'block', marginBottom: 12 }}>
            {t(locale, 'plugins.mcp.hint')}
          </Text>
        )}

        {/* A failed FIRST load shows no rows at all (nothing was ever read). A failed
            REFRESH keeps the last-known-good list on screen — read-only, because
            `editable` is false while an error is showing — instead of replacing a
            working list with an empty page the user cannot explain. */}
        {failed && !loaded ? null : loaded && servers.length === 0 ? (
          <Empty description={t(locale, 'plugins.mcp.empty')} style={{ marginTop: 24 }} />
        ) : (
          <List
            loading={busy === 'load' && !loaded}
            dataSource={servers}
            renderItem={(row) => {
              const view = statusViewFor(statusMap.get(row.id))
              return (
                <List.Item
                  key={row.id}
                  data-ft-mcp-row={row.id}
                  actions={[
                    <ToggleButton
                      key="toggle"
                      row={row}
                      locale={locale}
                      disabled={!editable || busy === 'save'}
                      onChange={(on) => void toggleEnabled(row, on)}
                    />,
                    <Button
                      key="edit"
                      type="text"
                      size="small"
                      icon={<EditOutlined />}
                      disabled={!editable || busy === 'save'}
                      onClick={() => openEdit(row)}
                      aria-label={`${t(locale, 'plugins.mcp.edit')} ${row.name}`}
                      title={t(locale, 'plugins.mcp.edit')}
                    />,
                    <Button
                      key="delete"
                      type="text"
                      size="small"
                      danger
                      icon={<DeleteOutlined />}
                      disabled={!editable || busy === 'save'}
                      onClick={() => setDeleteTarget(row)}
                      aria-label={`${t(locale, 'common.delete')} ${row.name}`}
                      title={t(locale, 'common.delete')}
                    />,
                  ]}
                >
                  <List.Item.Meta
                    title={
                      <Space size={8} wrap>
                        <Text strong>{row.name}</Text>
                        {/* Transport and state are protocol/state vocabulary, kept
                            untranslated on purpose: they are the same words in
                            agent/mcp.json, in main's status and in bug reports. */}
                        <Tag>{row.transport}</Tag>
                        <StatusTag row={row} view={view} />
                        <Text type="secondary" data-ft-mcp-tools={row.id}>
                          {t(locale, 'plugins.mcp.tools', { n: view.toolCount })}
                        </Text>
                      </Space>
                    }
                    description={
                      <span
                        className="ft-skill-desc"
                        title={row.transport === 'stdio' ? row.command : row.url}
                        style={{ opacity: row.enabled ? 1 : 0.55 }}
                      >
                        {row.transport === 'stdio'
                          ? commandPreview({ command: row.command, args: row.args ?? [], cwd: row.cwd })
                          : row.url}
                      </span>
                    }
                  />
                </List.Item>
              )
            }}
          />
        )}
      </div>

      {/* ── add / edit ───────────────────────────────────────────────────── */}
      <Modal
        open={editor !== null}
        title={editor?.originalId ? t(locale, 'plugins.mcp.edit') : t(locale, 'plugins.mcp.add')}
        okText={t(locale, 'common.save')}
        cancelText={t(locale, 'common.cancel')}
        okButtonProps={{ disabled: !editable }}
        onCancel={() => setEditor(null)}
        onOk={() => void commitEditor()}
        destroyOnHidden
      >
        {editor ? (
          <Space direction="vertical" size={8} style={{ width: '100%' }}>
            <FieldLabel>{t(locale, 'plugins.mcp.name')}</FieldLabel>
            <Input
              value={editor.draft.name}
              aria-label={t(locale, 'plugins.mcp.name')}
              onChange={(e) =>
                setEditor({ ...editor, draft: { ...editor.draft, name: e.target.value }, fieldError: null })
              }
            />
            <FieldLabel>{t(locale, 'plugins.mcp.transport')}</FieldLabel>
            <Space size={8}>
              {(['stdio', 'http'] as const).map((kind) => (
                <Button
                  key={kind}
                  size="small"
                  type={editor.draft.transport === kind ? 'primary' : 'default'}
                  aria-pressed={editor.draft.transport === kind}
                  data-ft-mcp-transport={kind}
                  onClick={() =>
                    setEditor({ ...editor, draft: { ...editor.draft, transport: kind }, fieldError: null })
                  }
                >
                  {kind}
                </Button>
              ))}
            </Space>
            {editor.draft.transport === 'stdio' ? (
              <>
                <FieldLabel>{t(locale, 'plugins.mcp.command')}</FieldLabel>
                <Input
                  value={editor.draft.command}
                  aria-label={t(locale, 'plugins.mcp.command')}
                  onChange={(e) =>
                    setEditor({ ...editor, draft: { ...editor.draft, command: e.target.value }, fieldError: null })
                  }
                />
                <FieldLabel>{t(locale, 'plugins.mcp.args')}</FieldLabel>
                <Input
                  value={editor.draft.argsText}
                  aria-label={t(locale, 'plugins.mcp.args')}
                  placeholder={'["-y","@modelcontextprotocol/server-filesystem"]'}
                  onChange={(e) =>
                    setEditor({ ...editor, draft: { ...editor.draft, argsText: e.target.value }, fieldError: null })
                  }
                />
                <FieldLabel>{t(locale, 'plugins.mcp.cwd')}</FieldLabel>
                <Input
                  value={editor.draft.cwd}
                  aria-label={t(locale, 'plugins.mcp.cwd')}
                  placeholder="/home/me/project"
                  onChange={(e) =>
                    setEditor({ ...editor, draft: { ...editor.draft, cwd: e.target.value }, fieldError: null })
                  }
                />
              </>
            ) : (
              <>
                <FieldLabel>{t(locale, 'plugins.mcp.url')}</FieldLabel>
                <Input
                  value={editor.draft.url}
                  aria-label={t(locale, 'plugins.mcp.url')}
                  placeholder="https://example.com/mcp"
                  onChange={(e) =>
                    setEditor({ ...editor, draft: { ...editor.draft, url: e.target.value }, fieldError: null })
                  }
                />
              </>
            )}
            {editor.fieldError ? (
              <Text type="danger" data-ft-mcp-field-error={editor.fieldError}>
                {t(locale, editor.fieldError)}
              </Text>
            ) : null}
          </Space>
        ) : null}
      </Modal>

      {/* ── stdio consent ────────────────────────────────────────────────── */}
      <Modal
        open={consent !== null}
        title={t(locale, 'plugins.mcp.consentTitle')}
        okText={t(locale, 'plugins.mcp.consentOk')}
        cancelText={t(locale, 'common.cancel')}
        okButtonProps={{ danger: true }}
        cancelButtonProps={{ autoFocus: true }}
        onCancel={() => setConsent(null)}
        onOk={() => void confirmConsent()}
        destroyOnHidden
      >
        <Space direction="vertical" size={8} style={{ width: '100%' }}>
          <Text>{t(locale, 'plugins.mcp.consentBody')}</Text>
          {consentTargets.map((entry) => {
            const fp = fingerprintOf(entry)
            return (
              <div key={entry.id} data-ft-mcp-consent-entry={entry.id}>
                {/* Text nodes, so a command containing `<`/`&` prints literally. */}
                <pre data-ft-mcp-consent-command="" style={BLOCK}>
                  {fp ? commandPreview(fp) : ''}
                </pre>
                {fp?.cwd ? (
                  <pre data-ft-mcp-consent-cwd="" style={BLOCK}>
                    {fp.cwd}
                  </pre>
                ) : null}
              </div>
            )
          })}
        </Space>
      </Modal>

      {/* ── delete ───────────────────────────────────────────────────────── */}
      <Modal
        open={deleteTarget !== null}
        title={t(locale, 'plugins.mcp.deleteConfirm', { name: deleteTarget?.name ?? '' })}
        okText={t(locale, 'common.delete')}
        cancelText={t(locale, 'common.cancel')}
        okButtonProps={{ danger: true }}
        onCancel={() => setDeleteTarget(null)}
        onOk={() => void confirmDelete()}
        destroyOnHidden
      >
        <Text type="secondary">{t(locale, 'common.deleteConfirm')}</Text>
      </Modal>
    </div>
  )
}

function FieldLabel({ children }: { children: React.ReactNode }): JSX.Element {
  return (
    <Text type="secondary" style={{ fontSize: 12 }}>
      {children}
    </Text>
  )
}

/**
 * A plain `<button role="switch">` rather than antd's `Switch`: the row's state
 * has to read as text ("enabled"/"disabled") for the toggle's consequence
 * (a local process) to be visible without hovering, and a real `<button>` keeps
 * the click path testable in the DOM gate.
 */
function ToggleButton({
  row,
  locale,
  disabled,
  onChange,
}: {
  row: McpServerEntry
  locale: string
  disabled: boolean
  onChange: (enabled: boolean) => void
}): JSX.Element {
  return (
    <Tooltip title={t(locale, 'plugins.mcp.enable')}>
      <button
        type="button"
        role="switch"
        aria-checked={row.enabled}
        aria-label={`${t(locale, 'plugins.mcp.enable')} ${row.name}`}
        disabled={disabled}
        data-ft-mcp-toggle={row.id}
        onClick={() => onChange(!row.enabled)}
        style={{
          cursor: disabled ? 'not-allowed' : 'pointer',
          border: '1px solid rgba(127,127,127,0.4)',
          borderRadius: 10,
          padding: '1px 8px',
          fontSize: 12,
          background: row.enabled ? 'var(--ft-accent, #1668dc)' : 'transparent',
          color: row.enabled ? '#fff' : 'inherit',
        }}
      >
        {row.enabled ? t(locale, 'plugins.enabled') : t(locale, 'plugins.disabled')}
      </button>
    </Tooltip>
  )
}

function StatusTag({ row, view }: { row: McpServerEntry; view: StatusView }): JSX.Element {
  const color = view.state === 'connected' ? 'success' : view.state === 'error' ? 'error' : 'default'
  const tag = (
    <Tag color={color} data-ft-mcp-state={row.id}>
      {view.state}
    </Tag>
  )
  if (view.state !== 'error' || !view.error) return tag
  // Verbatim from main; shown in a tooltip, never parsed as markup.
  return <Tooltip title={view.error}>{tag}</Tooltip>
}