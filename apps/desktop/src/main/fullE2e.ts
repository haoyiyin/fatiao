/**
 * Comprehensive e2e: registry contract, scheduler/automation regression,
 * workflow graph stress (illogical inputs), session folder store, skills of
 * automation store, model-error classification. Headless (no BrowserWindow),
 * isolated temp dataRoot.
 * Run: node apps/desktop/scripts/run-full-e2e.mjs
 */
import { app } from 'electron'
import { join } from 'node:path'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { setDataRoot } from './automation/backend'
import {
  setWorkflowDataRoot,
  saveWorkflow,
  getWorkflow,
  getWorkflowBySession,
  genWorkflowId,
  deleteWorkflowBySession,
  deleteWorkflow,
  listWorkflowSummaries,
} from './workflow/store'
import {
  setSessionsDataRoot,
  ensureSessionDir,
  deleteSessionDir,
  resolveSessionAbsolutePath,
} from './session/store'
import {
  setAutomationsDataRoot,
  upsertAutomation,
  removeAutomation,
  snapshotWorkflowForAutomation,
  listAutomations,
  refreshSnapshotsForWorkflow,
  removeAutomationsForWorkflow,
  listAutomationsByWorkflowId,
} from './workflow/automationsStore'
import { registerCoreTools, listTools, invokeTool } from './tools'
import { openPiSessionManager, resolvePiSessionDir } from './agent/piSessionStore'
import type { Observation } from './tools'
import { workflowRunRegistry } from './workflow/runner'
import { startScheduler, stopScheduler } from './workflow/scheduler'
import { startWorkflowRun, waitForWorkflowTerminal } from './workflow/runService'
import { classifyAgentError } from './agent/agentErrors'
import type { WorkflowDocument } from './workflow/schema'

type Case = { name: string; pass: boolean; detail: string }
const results: Case[] = []
let failed = 0

function check(name: string, pass: boolean, detail: string): void {
  if (!pass) failed++
  results.push({ name, pass, detail })
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name} | ${detail}`)
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

const errMsg = (o: Observation): string => (o.ok ? '' : o.message ?? '')

function linearGraph(opts: {
  title?: string
  waitMs?: number
  runMode?: 'sandbox' | 'real'
  toolNode?: { toolId: string; args: Record<string, unknown> }
  withIf?: boolean
}): WorkflowDocument {
  const nodes: WorkflowDocument['nodes'] = [
    { id: 's', type: 'start', position: { x: 0, y: 0 }, data: { kind: 'start' } },
  ]
  const edges: WorkflowDocument['edges'] = []
  let prev = 's'
  if (opts.withIf) {
    nodes.push({
      id: 'if1',
      type: 'if',
      position: { x: 0, y: 60 },
      data: { kind: 'if', op: 'truthy', left: { src: 'literal', value: true } },
    })
    edges.push({ id: 'e-if', source: 's', target: 'if1' })
    prev = 'if1'
  }
  if (opts.waitMs) {
    nodes.push({
      id: 'w',
      type: 'wait',
      position: { x: 0, y: 120 },
      data: { kind: 'wait', ms: opts.waitMs },
    })
    edges.push({ id: 'e-w', source: prev, target: 'w' })
    prev = 'w'
  }
  if (opts.toolNode) {
    nodes.push({
      id: 't',
      type: 'tool',
      position: { x: 0, y: 180 },
      data: { kind: 'tool', toolId: opts.toolNode.toolId, args: opts.toolNode.args, label: 't' },
    })
    edges.push({ id: 'e-t', source: prev, target: 't' })
    prev = 't'
  }
  nodes.push({ id: 'e', type: 'end', position: { x: 0, y: 240 }, data: { kind: 'end' } })
  edges.push({ id: 'e-end', source: prev, target: 'e' })
  return {
    version: 1,
    id: genWorkflowId(),
    title: opts.title ?? 'e2e',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    sessionId: null,
    entryNodeId: 's',
    nodes,
    edges,
    runMode: opts.runMode ?? 'real',
  }
}

async function runDoc(doc: WorkflowDocument, timeoutMs = 15000): Promise<string> {
  const runKey = doc.sessionId ?? doc.id
  const res = await startWorkflowRun(
    { workflowId: doc.id, mode: doc.runMode },
    { invokeTool, getMainWindow: () => null },
  )
  if (!res.ok) return `start:${res.message}`
  const summary = await waitForWorkflowTerminal(res.value.runKey, res.value.runId, {
    timeoutMs,
  })
  return `${summary.status}${summary.message ? `:${summary.message}` : ''}`
}

async function main(): Promise<number> {
  const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-full-e2e-'))
  process.env['FATIAO_DATA_ROOT'] = dataRoot
  setDataRoot(dataRoot)
  setWorkflowDataRoot(dataRoot)
  setSessionsDataRoot(dataRoot)
  setAutomationsDataRoot(dataRoot)
  mkdirSync(join(dataRoot, 'Generate'), { recursive: true })
  mkdirSync(join(dataRoot, 'sessions'), { recursive: true })
  registerCoreTools(() => null)
  console.log(`dataRoot=${dataRoot}`)
  console.log(`tools.list count=${listTools().length}`)

  // ── 1. Registry key contract (bug 1 regression guard) ──────────────
  {
    const h1 = workflowRunRegistry.beginRun('doc1', 'doc1', null)
    check('registry.beginRun', !!h1 && workflowRunRegistry.isRunning(), 'run started')
    if (h1) {
      workflowRunRegistry.finishRun('doc1', 'done', h1.runId)
      check(
        'registry.finishRun.matchingKey',
        !workflowRunRegistry.isRunning() && workflowRunRegistry.getStatus('doc1') === 'done',
        'status done after matching-key finish',
      )
    }
    // Wrong-key finish must NOT unstick (documents the old `auto:${id}` wedge)
    const h2 = workflowRunRegistry.beginRun('doc2', 'doc2', null)
    if (h2) {
      workflowRunRegistry.finishRun('auto:xxx', 'done', h2.runId)
      check(
        'registry.finishRun.wrongKeyNoop',
        workflowRunRegistry.isRunning(),
        'wrong key leaves run stuck running (scheduler must never do this)',
      )
      workflowRunRegistry.finishRun('doc2', 'done', h2.runId)
      check('registry.recover', !workflowRunRegistry.isRunning(), 'matching key recovers')
    }
  }

  // ── 2. Model error classification (bug 2: misleading E_MODEL_ERROR) ─
  check(
    'classify.ConnectionError',
    classifyAgentError('Connection error.').code === 'E_MODEL_NETWORK',
    '"Connection error." → E_MODEL_NETWORK (was E_MODEL_ERROR)',
  )
  check(
    'classify.Auth',
    classifyAgentError('401: Unauthorized. Incorrect API key provided').code === 'E_MODEL_AUTH',
    '401 → E_MODEL_AUTH',
  )
  check(
    'classify.Generic',
    classifyAgentError('500: internal error').code === 'E_MODEL_ERROR',
    'unknown 500 → E_MODEL_ERROR',
  )
  check(
    'classify.NoResponse',
    classifyAgentError('模型无响应').code === 'E_NO_RESPONSE',
    'no response → E_NO_RESPONSE',
  )
  check(
    'classify.ModelNotFound',
    classifyAgentError('Model deepseek/nope not found in pi registry').code === 'E_MODEL_NOT_FOUND',
    'model not found → E_MODEL_NOT_FOUND',
  )

  // ── 3. Workflow apply surface via workflow.apply tool (illogical input) ─
  {
    // replace with zero start nodes → structural failure
    const r0 = await invokeTool('workflow.apply', {
      sessionId: 't-invalid',
      mode: 'replace',
      workflow: { nodes: [], edges: [] },
    })
    check(
      'apply.noStartNodes',
      r0.ok === false && /start/i.test(errMsg(r0)),
      `reject no-start graph (${errMsg(r0)})`,
    )
    // replace with unknown tool node → tool validation failure
    const r1 = await invokeTool('workflow.apply', {
      sessionId: 't-badtool',
      mode: 'replace',
      workflow: {
        entryNodeId: 's',
        nodes: [
          { id: 's', type: 'start', position: { x: 0, y: 0 }, data: { kind: 'start' } },
          {
            id: 'x',
            type: 'tool',
            position: { x: 0, y: 60 },
            data: { kind: 'tool', toolId: 'no.such.tool', args: {} },
          },
          { id: 'e', type: 'end', position: { x: 0, y: 120 }, data: { kind: 'end' } },
        ],
        edges: [
          { id: 'a', source: 's', target: 'x' },
          { id: 'b', source: 'x', target: 'e' },
        ],
      },
    })
    check('apply.unknownTool', r1.ok === false && /tool/i.test(errMsg(r1)), `reject unknown tool (${errMsg(r1)})`)

    // patch metadata op on missing doc must NOT seed ghost graph
    const r2 = await invokeTool('workflow.apply', {
      sessionId: 't-meta-no-doc',
      mode: 'patch',
      ops: [{ op: 'setRunMode', runMode: 'real' }],
    })
    check('patch.metaNoDoc', r2.ok === false, `metadata patch w/o doc fails (${errMsg(r2)})`)
    const ghost = getWorkflowBySession('t-meta-no-doc')
    check('patch.metaNoDoc.noGhost', ghost === null, 'no ghost graph created')

    // structural patch on missing doc seeds start+end
    const r3 = await invokeTool('workflow.apply', {
      sessionId: 't-seed',
      mode: 'patch',
      ops: [{ op: 'setNode', node: { id: 'n1', type: 'tool', position: { x: 0, y: 0 }, data: { kind: 'tool', toolId: 'system.beep', args: { times: 1 } } } }],
    })
    check('patch.structSeeds', r3.ok === true, 'structural op seeds empty graph')
    const seeded = getWorkflowBySession('t-seed')
    check('patch.structSeeded.start', !!seeded && seeded.nodes.some((n) => n.type === 'start'), 'seeded graph has start')

    // patch ops with invalid shape → zod failure
    const r4 = await invokeTool('workflow.apply', {
      sessionId: 't-seed',
      mode: 'patch',
      ops: [{ op: 'setRunMode' }],
    })
    check('patch.badOp', r4.ok === false, `malformed op rejected (${errMsg(r4)})`)

    // cyclic graph accepted by validation (runner must not infinite-loop on it — documented, not run)
    const cyc = await invokeTool('workflow.apply', {
      sessionId: 't-cycle',
      mode: 'replace',
      workflow: {
        entryNodeId: 's',
        nodes: [
          { id: 's', type: 'start', position: { x: 0, y: 0 }, data: { kind: 'start' } },
          { id: 'a', type: 'wait', position: { x: 0, y: 60 }, data: { kind: 'wait', ms: 5 } },
          { id: 'e', type: 'end', position: { x: 0, y: 120 }, data: { kind: 'end' } },
        ],
        edges: [
          { id: 'c1', source: 's', target: 'a' },
          { id: 'c2', source: 'a', target: 'a' }, // self-loop on wait
          { id: 'c3', source: 'a', target: 'e' },
        ],
      },
    })
    check('apply.selfLoopAccepted', cyc.ok === true, 'self-loop accepted at apply (runner treats as one exec)')
  }

  // ── 4. Workflow runner execution (real mode, control flow) ──────────
  {
    const linear = linearGraph({ waitMs: 20, title: 'linear' })
    saveWorkflow(linear)
    const s1 = await runDoc(linear)
    check('run.linear', s1 === 'done', `linear run → ${s1}`)

    const withIf = linearGraph({ waitMs: 10, withIf: true, title: 'if' })
    saveWorkflow(withIf)
    const s2 = await runDoc(withIf)
    check('run.if', s2 === 'done', `if run → ${s2}`)

    // tool node: system.beep is harmless-ish (1 beep). Use wait-only to stay quiet.
    const beepDoc = linearGraph({ waitMs: 5, toolNode: { toolId: 'system.beep', args: { times: 1 } }, title: 'beep' })
    saveWorkflow(beepDoc)
    const s3 = await runDoc(beepDoc)
    check('run.tool', s3 === 'done', `tool node run → ${s3}`)

    // cancel: long wait, abort mid-run
    const longDoc = linearGraph({ waitMs: 4000, title: 'long' })
    saveWorkflow(longDoc)
    const runKey = longDoc.sessionId ?? longDoc.id
    const res = await startWorkflowRun(
      { workflowId: longDoc.id },
      { invokeTool, getMainWindow: () => null },
    )
    check('run.long.started', res.ok === true, 'long run started')
    if (res.ok) {
      await sleep(150)
      const aborted = workflowRunRegistry.abortRun(res.value.runKey)
      const summary = await waitForWorkflowTerminal(res.value.runKey, res.value.runId, { timeoutMs: 8000 })
      check('run.cancel', aborted && summary.status === 'cancelled', `cancel → ${summary.status}`)
      void runKey
    }

    // concurrency: second run while first active → rejected
    const c1 = linearGraph({ waitMs: 600, title: 'c1' })
    saveWorkflow(c1)
    const c2 = linearGraph({ waitMs: 600, title: 'c2' })
    saveWorkflow(c2)
    const first = await startWorkflowRun({ workflowId: c1.id }, { invokeTool, getMainWindow: () => null })
    check('run.concurrent.first', first.ok === true, 'first run ok')
    if (first.ok) {
      const second = await startWorkflowRun({ workflowId: c2.id }, { invokeTool, getMainWindow: () => null })
      check('run.concurrent.reject', second.ok === false, `second run rejected (${second.ok ? '' : second.message})`)
      await waitForWorkflowTerminal(first.value.runKey, first.value.runId, { timeoutMs: 8000 })
    }
  }

  // ── 5. Session folder store ──────────────────────────────────────────
  {
    // folderName: first 5 code points, strips invalid chars
    const a = ensureSessionDir('sess-a', '打开微\n信并发送消息')
    check('session.folder5cp', a.folderName === '打开微信', `folderName=${a.folderName}`)
    const b = ensureSessionDir('sess-b', 'a/b\\c:d*e?f"g<h>i|j')
    check('session.folderStrip', b.folderName === 'abc', `strip invalid chars → ${b.folderName}`)
    const c = ensureSessionDir('sess-c', '   ')
    check('session.folderEmpty', c.folderName === 'task', `empty → ${c.folderName}`)
    // session folder: control chars stripped (newline crashed mkdir)
    const cr = ensureSessionDir('sess-cr', '行1\n行2')
    check('session.controlChars', /[\u0000-\u001f]/.test(cr.folderName) === false, `strip control chars → ${JSON.stringify(cr.folderName)}`)
    // same-day collision → _2
    ensureSessionDir('sess-d1', '打开微')
    const d = ensureSessionDir('sess-d2', '打开微')
    check('session.folderCollision', d.folderName === '打开微_2', `collision → ${d.folderName}`)
    // idempotent
    const a2 = ensureSessionDir('sess-a', 'other')
    check('session.idempotent', a2.relativeDir === a.relativeDir, 'same session → same dir')

    // session delete unlinks sessionId but workflow survives in library
    ensureSessionDir('sess-del', '删除级联测试')
    const sessWf = linearGraph({ waitMs: 5, title: 'sesswf' })
    sessWf.sessionId = 'sess-del'
    saveWorkflow(sessWf)
    check('session.workflowBound', getWorkflow(sessWf.id) !== null, 'workflow saved')
    deleteSessionDir('sess-del')
    const cascaded = deleteWorkflowBySession('sess-del')
    const survived = getWorkflow(sessWf.id)
    check('session.deleteCascade', cascaded === true && survived !== null, 'workflow survives session delete')
    check('session.sessionIdCleared', survived?.sessionId === null, 'sessionId cleared on index entry')
    const summaries = listWorkflowSummaries()
    check('library.survivesSessionDelete', summaries.some((s) => s.id === sessWf.id), 'workflow still in library list')

    // path jail: poisoned relativeDir entry resolves to null
    const indexFile = join(dataRoot, 'sessions', 'index.json')
    const idx = JSON.parse(readFileSync(indexFile, 'utf8'))
    idx.items.push({
      sessionId: 'sess-evil',
      relativeDir: '..\\..\\..\\Windows\\System32',
      createdDate: '20260804',
      folderName: 'evil',
      createdAt: Date.now(),
    })
    writeFileSync(indexFile, JSON.stringify(idx))
    check('session.pathJail', resolveSessionAbsolutePath('sess-evil') === null, 'poisoned relativeDir → null')
  }

  // ── 5b. PI session (pi-sessions dir + continuity, no LLM) ──────────
  {
    const e = ensureSessionDir('sess-pi-ctx', '上下文测试')
    const piDir = resolvePiSessionDir(e.absolutePath)

    // First open creates dir
    const sm1 = openPiSessionManager(e.absolutePath)
    check('pi.sessionDir', existsSync(piDir), `pi-sessions dir created at ${piDir}`)
    check('pi.sessionFileAfterOpen', typeof sm1.getSessionFile() === 'string' && sm1.getSessionFile()!.length > 0, 'session file path exists after open')

    // pi only flushes to disk after an assistant message exists (user-only stays RAM).
    const entryId = sm1.appendMessage({ role: 'user', content: 'hello-ctx-e2e', timestamp: Date.now() })
    sm1.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'ack-ctx-e2e' }],
      timestamp: Date.now(),
      stopReason: 'stop',
    } as Parameters<typeof sm1.appendMessage>[0])
    check('pi.appendMessage', typeof entryId === 'string' && entryId.length > 0, `entryId=${entryId}`)
    check('pi.entriesAfterAppend', sm1.getEntries().length >= 2, `entries=${sm1.getEntries().length}`)

    // Reopen same cwd → continue same session (entries preserved on disk)
    const sm2 = openPiSessionManager(e.absolutePath)
    const entries2 = sm2.getEntries()
    check('pi.sessionReuse', entries2.length >= 2, `reopened entries=${entries2.length}`)

    const ctx = sm2.buildSessionContext()
    check('pi.sessionContinuity', ctx.messages.length >= 1, `context messages=${ctx.messages.length}`)
  }

  // ── 6. Automations store + snapshot lifecycle ─────────────────────────
  {
    const doc = linearGraph({ waitMs: 5, title: 'auto-wf' })
    saveWorkflow(doc)
    const auto = upsertAutomation({
      name: 'e2e',
      workflowId: doc.id,
      enabled: true,
      schedule: { kind: 'interval', intervalMs: 30_000 },
      maxRuns: 3,
    })
    check('auto.upsert', !!auto.id && auto.enabled === true, `id=${auto.id}`)
    const snapOk = snapshotWorkflowForAutomation(auto.id, doc.id)
    check('auto.snapshot', snapOk === true && existsSync(join(dataRoot, 'automations', auto.id, 'workflow.json')), 'snapshot written')
    check('auto.unsafeIdRejected', (() => {
      try {
        upsertAutomation({ id: '../../evil', name: 'x', workflowId: doc.id })
        return false
      } catch {
        return true
      }
    })(), 'assertSafeAutoId rejects path traversal')
    // refresh keeps snapshot in sync with edited graph
    doc.title = 'edited'
    saveWorkflow(doc)
    refreshSnapshotsForWorkflow(doc.id)
    const snapRaw = readFileSync(join(dataRoot, 'automations', auto.id, 'workflow.json'), 'utf8')
    check('auto.refreshSnapshot', JSON.parse(snapRaw).title === 'edited', 'snapshot refreshed on workflow edit')
    // remove cleans snapshot dir
    removeAutomation(auto.id)
    check('auto.removeCleanup', !existsSync(join(dataRoot, 'automations', auto.id)), 'snapshot dir removed')
  }

  // ── 6b. Library: list order, delete cascade with automations ─────────
  {
    // listOrderDesc: save two workflows with staggered updatedAt
    const wfA = linearGraph({ waitMs: 1, title: 'wwf-old' })
    saveWorkflow(wfA)
    await sleep(5)
    const wfB = linearGraph({ waitMs: 1, title: 'wwf-new' })
    saveWorkflow(wfB)
    const order = listWorkflowSummaries()
    const idxA = order.findIndex((s) => s.id === wfA.id)
    const idxB = order.findIndex((s) => s.id === wfB.id)
    check('library.listOrderDesc', idxA >= 0 && idxB >= 0 && idxB < idxA, `newer (idx=${idxB}) before older (idx=${idxA})`)

    // deleteWorkflow + removeAutomationsForWorkflow: both gone
    const wfDel = linearGraph({ waitMs: 1, title: 'wf-del-me' })
    saveWorkflow(wfDel)
    upsertAutomation({ name: 'auto-del', workflowId: wfDel.id, enabled: true, schedule: { kind: 'interval', intervalMs: 60_000 } })
    const autosBefore = listAutomationsByWorkflowId(wfDel.id)
    check('library.autoBound', autosBefore.length === 1, `automation linked before delete (${autosBefore.length})`)
    removeAutomationsForWorkflow(wfDel.id)
    deleteWorkflow(wfDel.id)
    const autosAfter = listAutomationsByWorkflowId(wfDel.id)
    const wfAfter = getWorkflow(wfDel.id)
    check('library.deleteRemovesAutomations', autosAfter.length === 0 && wfAfter === null, `autos=${autosAfter.length} wf=${wfAfter ? 'exists' : 'null'}`)
  }

  // ── 7. Scheduler regression (bug 1): interval automation fires repeatedly ─
  {
    const doc = linearGraph({ waitMs: 10, title: 'sched-wf' })
    saveWorkflow(doc)
    // SCH-INTERVAL seeds lastRunAt on enable — pass past lastRunAt so interval is due now.
    const auto = upsertAutomation({
      name: 'sched',
      workflowId: doc.id,
      enabled: true,
      schedule: { kind: 'interval', intervalMs: 30_000 },
      lastRunAt: Date.now() - 31_000,
      runCount: 0,
      lastStatus: null,
    })
    snapshotWorkflowForAutomation(auto.id, doc.id)

    startScheduler()
    const deadline1 = Date.now() + 25_000
    let fired1 = false
    while (Date.now() < deadline1) {
      const a = listAutomations().find((x) => x.id === auto.id)
      if (a && a.runCount >= 1 && a.lastStatus != null) {
        fired1 = true
        break
      }
      await sleep(500)
    }
    const after1 = listAutomations().find((x) => x.id === auto.id)
    check(
      'scheduler.firstFire',
      fired1 && !workflowRunRegistry.isRunning(),
      `first fire runCount=${after1?.runCount} lastStatus=${after1?.lastStatus} running=${workflowRunRegistry.isRunning()}`,
    )

    // Second fire proves registry lock is NOT wedged (old bug: stuck after 1st)
    const deadline2 = Date.now() + 45_000
    let fired2 = false
    while (Date.now() < deadline2) {
      const a = listAutomations().find((x) => x.id === auto.id)
      if (a && a.runCount >= 2 && a.lastStatus === 'ok') {
        fired2 = true
        break
      }
      await sleep(500)
    }
    const after2 = listAutomations().find((x) => x.id === auto.id)
    check(
      'scheduler.secondFire',
      fired2 && !workflowRunRegistry.isRunning(),
      `second fire runCount=${after2?.runCount} lastStatus=${after2?.lastStatus} running=${workflowRunRegistry.isRunning()}`,
    )
    stopScheduler()
  }

  const report = { dataRoot, total: results.length, pass: results.length - failed, fail: failed, results }
  const outReport = join(tmpdir(), 'fatiao-full-e2e-report.json')
  writeFileSync(outReport, JSON.stringify(report, null, 2), 'utf8')
  console.log(`\n=== SUMMARY pass=${report.pass} fail=${report.fail} total=${report.total}`)
  console.log(`report: ${outReport}`)
  for (const r of results.filter((x) => !x.pass)) console.log(` - ${r.name}: ${r.detail}`)
  return failed === 0 ? 0 : 1
}

app.whenReady().then(async () => {
  let code = 1
  try {
    code = await main()
  } catch (e) {
    console.error('fullE2e crashed', e)
    code = 1
  } finally {
    app.exit(code)
  }
})

app.on('window-all-closed', () => {})
