// WHY: pins the Lane 5 renderer-core host QA fixes in one focused gate:
// C2/C4 (SessionContext), C3 (useArtifactDraft), C5 (MessageList),
// C6 (LeftSidebar/AppShell), C7 (NewTaskPage), C10 (CsvEditor),
// C11 (useAgentBridge/QueueStrip), C16 (storage), C19 (ArtifactEditorShell/OutputPanel).
// Run: node --import tsx apps/desktop/src/renderer/src/state/hostCoreFixes.selfcheck.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const readHere = (name) => readFileSync(join(here, name), 'utf8')
const readRel = (rel) => readFileSync(join(here, '..', rel), 'utf8')
const norm = (s) => s.replace(/\s+/g, ' ')

const SRC = {
  sessionContext: readHere('SessionContext.tsx'),
  storage: readHere('storage.ts'),
  useArtifactDraft: readRel('output/editors/useArtifactDraft.ts'),
  artifactEditorShell: readRel('output/editors/ArtifactEditorShell.tsx'),
  outputPanel: readRel('output/OutputPanel.tsx'),
  messageList: readRel('chat/MessageList.tsx'),
  newTaskPage: readRel('chat/NewTaskPage.tsx'),
  queueStrip: readRel('chat/QueueStrip.tsx'),
  useAgentBridge: readRel('hooks/useAgentBridge.ts'),
  leftSidebar: readRel('layout/LeftSidebar.tsx'),
  appShell: readRel('layout/AppShell.tsx'),
  csvEditor: readRel('output/editors/CsvEditor.tsx'),
}

let checks = 0
const ok = (cond, label) => {
  checks++
  assert.ok(cond, label)
}

function testC2(src) {
  const s = norm(src.sessionContext)
  ok(s.includes('...(s.id === bootMainId && bootDraft ? { draftText: bootDraft } : {})'), 'C2: only the boot main chat hydrates bootDraft')
  ok(!s.includes('...(isMainChat(s.id) && bootDraft ? { draftText: bootDraft } : {})'), 'C2: bootDraft no longer leaks to every bot main chat')
}

function testC4(src) {
  const s = norm(src.sessionContext)
  ok((s.match(/let wasActive = false/g) || []).length === 3, 'C4: all three tab-close reducers track whether the closed tab was active')
  ok((s.match(/if \(!wasActive\) return closed/g) || []).length === 3, 'C4: closing an inactive tab never runs artifact activation')
  ok(/case 'ui\/closeBrowserTab'[\s\S]*?wasActive = !!\(s\.activeBrowserTabId === action\.tabId\)[\s\S]*?if \(!wasActive\) return closed/.test(s), 'C4: browser close guards activation')
  ok(/case 'ui\/closeComputerTab'[\s\S]*?wasActive = !!\(s\.activeComputerTab\)[\s\S]*?if \(!wasActive\) return closed/.test(s), 'C4: computer close guards activation')
  ok(/case 'ui\/closeWorkspaceTab'[\s\S]*?wasActive = !!\(s\.activeWorkspaceRoot === action\.root\)[\s\S]*?if \(!wasActive\) return closed/.test(s), 'C4: workspace close guards activation')
}

function testC3(src) {
  const s = norm(src.useArtifactDraft)
  const loadAt = s.indexOf('const load = useCallback(async () => {')
  const awaitAt = s.indexOf('await window.api.artifactGet({ id: artifactId })', loadAt)
  const seqAt = s.indexOf('const seq = ++loadSeqRef.current', loadAt)
  const guardAt = s.indexOf('if (!mountedRef.current || seq !== loadSeqRef.current || storeKeyRef.current !== artifactId) return', awaitAt)
  const dirtyAt = s.indexOf('if (state?.dirty) return', guardAt)
  const resetAt = s.indexOf('storeRef.current?.reset(c)', dirtyAt)
  ok(loadAt >= 0 && seqAt > loadAt && awaitAt > seqAt, 'C3: load() captures a sequence before awaiting artifactGet')
  ok(guardAt > awaitAt, 'C3: async load drops stale/unmounted/other-artifact responses')
  ok(dirtyAt > guardAt && resetAt > dirtyAt, 'C3: dirty local edits win over an async artifactGet response before reset')
  ok(/setDraft, flush, undo,/.test(s) || /setDraft,\s*flush,\s*undo/.test(s), 'C3: useArtifactDraft returns flush')
  ok(s.includes('const flush = useCallback(async () => { await storeRef.current?.flush() }, [])'), 'C3: flush is a real promise-returning store flush')
}

function testC5(src) {
  const s = norm(src.messageList)
  ok(/useEffect\(\(\) => \{ atTopHintRef\.current = false setAtTopReached\(false\) stickRef\.current = true setDetached\(false\) prevScrollTopRef\.current = 0 \}, \[active\?\.id\]\)/.test(s), 'C5: session switch resets stick/detached/prevScrollTop state')
  const clearAt = s.indexOf('const clearProgrammaticSoon = (gen: number): void => {')
  const clearBlock = s.slice(clearAt, clearAt + 320)
  ok(/window\.requestAnimationFrame\(\(\) => \{ window\.requestAnimationFrame\(\(\) => \{[^}]*if \(programmaticGenRef\.current === gen\) programmaticRef\.current = false/.test(clearBlock), 'C5: earlier frame cannot clear a newer programmatic scroll')
  ok(!/programmaticGenRef\.current !== gen\) programmaticRef\.current = true/.test(s), 'C5: removed the stale inverse generation write')
  const reattachAt = s.indexOf('const scheduleReattach = (): void => {')
  const reattach = s.slice(reattachAt, reattachAt + 650)
  ok(/const gen = \+\+programmaticGenRef\.current programmaticRef\.current = true innerEl\.scrollTop = innerEl\.scrollHeight prevScrollTopRef\.current = innerEl\.scrollTop clearProgrammaticSoon\(gen\)/.test(reattach), 'C5: observer auto-stick arms and generation-releases programmaticRef')
}

function testC6(src) {
  const ls = norm(src.leftSidebar)
  const helperAt = ls.indexOf('const handleSearchSessionSelect = async (sessionId: string, messageId?: string)')
  const helperEnd = ls.indexOf('const [rovingRowId, setRovingRowId]', helperAt)
  const helper = helperAt >= 0 && helperEnd > helperAt ? ls.slice(helperAt, helperEnd) : ''
  ok(helperAt >= 0 && helperEnd > helperAt, 'C6: LeftSidebar unified handleSearchSessionSelect helper exists')
  ok(helper.includes('let targetBotId = target?.botId ?? DEFAULT_BOT_ID'), 'C6: handleSearchSessionSelect normalizes omitted botId to DEFAULT_BOT_ID')
  ok(helper.includes('if (targetBotId !== (store.activeBotId ?? DEFAULT_BOT_ID))'), 'C6: handleSearchSessionSelect compares normalized bot against active bot')
  ok(/if \(targetBotId !== \(store\.activeBotId \?\? DEFAULT_BOT_ID\)\) \{\s*dispatch\(\{ type: 'session\/setActiveBot', botId: targetBotId \}\)/.test(helper), 'C6: handleSearchSessionSelect dispatches setActiveBot with normalized targetBotId')
  ok(ls.includes('onSelectSession={(sessionId) => { void handleSearchSessionSelect(sessionId) }}'), 'C6: onSelectSession routes through handleSearchSessionSelect')
  ok(ls.includes('onSelectMessage={(sessionId, messageId) => { void handleSearchSessionSelect(sessionId, messageId) }}'), 'C6: onSelectMessage routes through handleSearchSessionSelect so both jumps normalize target bot')
  ok(!ls.includes('if (targetBotId && targetBotId !=='), 'C6: omitted default-bot id no longer skips setActiveBot')
  const app = norm(src.appShell)
  ok(app.includes('const targetBotId = target?.botId ?? DEFAULT_BOT_ID'), 'C6: AppShell activity artifact jump normalizes default bot')
  ok(/if \(targetBotId !== \(store\.activeBotId \?\? DEFAULT_BOT_ID\)\) \{\s*dispatch\(\{ type: 'session\/setActiveBot', botId: targetBotId \}\)/.test(app), 'C6: AppShell activity artifact jump leaves custom bot for default bot sessions')
  ok(!app.includes('if (targetBotId && targetBotId !=='), 'C6: AppShell no longer truthy-skips default bot')
}

function testC7(src) {
  const s = norm(src.newTaskPage)
  const attachAt = s.indexOf('const handleAttachUnlocked = useCallback(async () => {')
  const attachEnd = s.indexOf('const handleAttach = useCallback', attachAt)
  const block = s.slice(attachAt, attachEnd)
  ok(/const mo = resolved \? parseModelValue\(resolved\) : null/.test(block), 'C7: attach-created session passes selected model override')
  ok(!block.includes('modelOverride: null'), 'C7: attach-created session no longer hardcodes modelOverride null')
  ok(/dispatch\(\{ type: 'session\/create', sessionId: sid, modelOverride: resolvedFromBotDefault \? null : mo, botId: store\.activeBotId \?\? undefined,? \}\)/.test(block), 'C7: session/create carries selected model + active bot')
  ok(/dispatch\(\{ type: 'session\/setPermissionMode', sessionId: sid, permissionMode \}\)/.test(block), 'C7: attach-created session preserves selected permissionMode')
  ok(block.indexOf('clearHeroDraft()') > block.indexOf("type: 'session/setDraftAttachments'"), 'C7: hero carrier clears after moving the draft')
  ok(block.includes("textRef.current = ''"), 'C7: live hero text ref clears so unmount flush cannot resurrect draft')
  ok(/\[store\.activeSessionId, store\.activeBotId, dispatch, locale, msg, pendingAttachments, projectPath, resolved, resolvedFromBotDefault, permissionMode, clearHeroDraft\]/.test(s), 'C7: attach callback deps include activeBotId/model/permission/clearHeroDraft')
}

function testC10(src) {
  const s = norm(src.csvEditor)
  const navAt = s.indexOf('if (isNavKey(e.key)) {')
  const nav = s.slice(navAt, navAt + 750)
  ok(/if \(e\.key === 'Tab'\) \{ const n = nextCell\(sel\.r1, sel\.c1, \{ rows, cols \}, e\.key as never, shift\) focusCell\(n\.row, n\.col\) return \}/.test(nav), 'C10: Tab/Shift+Tab always moves focus from selection end')
  ok(/const baseR = shift \? sel\.r1 : sel\.r const baseC = shift \? sel\.c1 : sel\.c/.test(nav), 'C10: Shift+Arrow extends from selection end, not anchor')
  ok(!/e\.shiftKey && \(e\.key === 'ArrowUp'[\s\S]{0,80}e\.key === 'Tab'/.test(nav), 'C10: Tab no longer extends selection as a range')
}

function testC11(src) {
  const qs = norm(src.queueStrip)
  const commitAt = qs.indexOf('const commitEdit = useCallback(async () => {')
  const commit = qs.slice(commitAt, commitAt + 950)
  ok(/finally \{\s*\/\/ Unconditionally close edit mode[\s\S]*?setEditingId\(null\)/.test(commit), 'C11: QueueStrip commitEdit always exits edit mode')
  ok(commit.includes("msg.warning(t(locale, 'queue.emptyReject'))\n      setEditingId(null)") || /queue\.emptyReject'\)\) setEditingId\(null\)/.test(commit), 'C11: empty edit also exits instead of trapping input')
  const b = norm(src.useAgentBridge)
  ok(b.includes('const heldEntryById = ('), 'C11: held row locator recovery helper exists')
  const cancelAt = b.indexOf('const cancelQueuedMessage = useCallback(')
  const cancel = b.slice(cancelAt, cancelAt + 1600)
  ok(/const heldRow = held\?\.find\(\(r\) => r\.id === id\)/.test(cancel), 'C11: cancel captures held row before removing it')
  ok(cancel.indexOf('const heldRow = held?.find') < cancel.indexOf('heldQueueRef.current.set(sid, rest)'), 'C11: held row captured before deletion')
  ok(/const entry = mirrorEntryById\(sid, id\) \?\? \(heldRow \? heldEntryById\(sid, heldRow\) : undefined\)/.test(cancel), 'C11: cancel forwards native remove via mirror or recovered held locator')
  ok(/window\.api\.agentQueueRemove\(\{ sessionId: sid, layer: entry\.layer, index: entry\.index, expectedText: entry\.text,? \}\)/.test(cancel), 'C11: held cancel still notifies main FIFO')
  const updateAt = b.indexOf('const updateQueuedMessage = useCallback(')
  const cancelStart = b.indexOf('const cancelQueuedMessage = useCallback(')
  const update = b.slice(updateAt, cancelStart)
  ok(/const loc = heldEntryById\(sid, heldRow\)/.test(update), 'C11: held-row edit recovers native locator')
  ok(/window\.api\.agentQueueEdit\(\{ sessionId: sid, layer: loc\.layer, index: loc\.index, expectedText: loc\.text, newText: trimmed,? \}\)/.test(update), 'C11: held-row edit notifies main via queue edit')
  ok(/heldQueueRef\.current\.set\( sid, held!\.map\(\(r\) => \(r\.id === id \? nextRow : r\)\),? \) bumpQueue\(\) return true/.test(update), 'C11: held-row edit updates heldQueueRef and succeeds cleanly')
}

function testC16(src) {
  const s = norm(src.storage)
  const catchAt = s.indexOf("console.error('[storage] saveSessions failed even after dropping _lastPages'")
  const snippet = s.slice(catchAt, catchAt + 280)
  ok(catchAt >= 0, 'C16: saveSessions second-failure branch exists')
  ok(!snippet.includes('localStorage.removeItem(STORAGE_KEY_SESSIONS)'), 'C16: failed save no longer wipes the last known-good sessions copy')
  ok(snippet.includes('notifySaveFailureOnce(err2)'), 'C16: failed save still surfaces save failure to the user')
}

function testC19(src) {
  const sh = norm(src.artifactEditorShell)
  const flushAt = sh.indexOf('const flushDraftBeforeExport = async (): Promise<boolean> => {')
  const flushBlock = sh.slice(flushAt, flushAt + 1100)
  ok(flushAt >= 0, 'C19: flushDraftBeforeExport returns boolean')
  ok(flushBlock.includes('active instanceof HTMLElement && editorAreaRef.current?.contains(active)'), 'C19: only blurs active element inside editor')
  ok(flushBlock.includes('active.blur()'), 'C19: active editor cell/input commits pending edit')
  ok(!sh.includes("window.dispatchEvent(new Event('blur'))"), 'C19: no global blur dispatch')
  ok(flushBlock.includes('await flush?.()'), 'C19: awaits draft.flush() directly')
  ok(flushBlock.indexOf('await flush?.()') < flushBlock.indexOf('while (Date.now() < deadline && draftStateRef.current.saving)'), 'C19: waits only while saving')
  ok(flushBlock.includes('if (st.dirty && !st.saving) return false'), 'C19: failed save aborts export')
  ok(/const flushed = await flushDraftBeforeExport\(\) if \(!flushed\) \{ setExportState\(\{ error:/.test(sh), 'C19: export aborts with visible error on flush failure')
  const op = norm(src.outputPanel)
  ok(op.includes('const creatingBrowserTabRef = useRef(false)'), 'C19: browser new-tab in-flight lock exists')
  ok(op.indexOf('if (creatingBrowserTabRef.current) return') > op.indexOf('ft-output-browser-btn'), 'C19: browser click checks in-flight lock to enforce 8-tab cap')
  ok(/creatingBrowserTabRef\.current = true[\s\S]{0,900}\.finally\(\(\) => \{ creatingBrowserTabRef\.current = false \}\)/.test(op), 'C19: browser lock always releases')
  ok(op.includes('disabled={!computerAvailable || store.activeSessionId === null}'), 'C19: computer button disabled when no active session')
}

// Negative controls: each mutation must make its fix's check fail.
function expectRed(fn, mutate, label) {
  const broken = structuredClone(SRC)
  mutate(broken)
  assert.throws(() => fn(broken), `${label}: negative control was not rejected`)
}

const SUITE = [
  ['C2', testC2, (s) => { s.sessionContext = s.sessionContext.replace('s.id === bootMainId && bootDraft', 'isMainChat(s.id) && bootDraft') }],
  ['C3', testC3, (s) => { s.useArtifactDraft = s.useArtifactDraft.replace('if (state?.dirty) return', '') }],
  ['C4', testC4, (s) => { s.sessionContext = s.sessionContext.replace(/if \(!wasActive\) return closed/, '') }],
  ['C5', testC5, (s) => { s.messageList = s.messageList.replace('if (programmaticGenRef.current === gen) programmaticRef.current = false', 'programmaticRef.current = false') }],
  ['C6', testC6, (s) => { s.leftSidebar = s.leftSidebar.replace('target?.botId ?? DEFAULT_BOT_ID', 'target?.botId ?? undefined') }],
  ['C7', testC7, (s) => { s.newTaskPage = s.newTaskPage.replace(/sessionId: sid,\s*modelOverride: resolvedFromBotDefault \? null : mo/, 'sessionId: sid, modelOverride: null') }],
  ['C10', testC10, (s) => { s.csvEditor = s.csvEditor.replace('const baseR = shift ? sel.r1 : sel.r', 'const baseR = sel.r') }],
  ['C11', testC11, (s) => { s.queueStrip = s.queueStrip.replace(/finally \{\s*\/\/ Unconditionally close edit mode[\s\S]*?setEditingId\(null\)\s*\}/, "finally { committingRef.current = false }") }],
  ['C16', testC16, (s) => { s.storage = s.storage.replace('notifySaveFailureOnce(err2)', "try { localStorage.removeItem(STORAGE_KEY_SESSIONS) } catch {} notifySaveFailureOnce(err2)") }],
  ['C19', testC19, (s) => { s.artifactEditorShell = s.artifactEditorShell.replace('if (st.dirty && !st.saving) return false', '') }],
]

for (const [name, fn] of SUITE) {
  fn(SRC)
  console.log(`PASS ${name}`)
}
for (const [name, fn, mutate] of SUITE) {
  expectRed(fn, mutate, name)
}
console.log(`PASS negative controls (${SUITE.length} mutants rejected)`)
console.log(`hostCoreFixes.selfcheck: PASSED ${checks} assertions`)
