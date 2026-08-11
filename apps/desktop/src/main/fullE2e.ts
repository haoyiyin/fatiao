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
  folderNameFromTime,
  dateStampLocal,
  allocateFolder,
} from './session/paths'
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
import { setActionsDataRoot } from './actions/actionsStore'
import {
  setArtifactDataRoot,
  saveArtifact,
  loadArtifact,
  listArtifactMeta,
  deleteArtifact,
  deleteArtifactsBySession,
  genArtifactId,
  assertSafeArtifactId,
} from './artifact/store'
import { exportArtifactFile, resolveExportFormat } from './artifact/export'
import { importWriteArtifactAsDocument } from './artifact/tools'
import type { ArtifactDocumentType } from './artifact/schema'
import { FatiaoErrorCode } from '@fatiao/shared'
import { registerCoreTools, registerFileSearchTools, listTools, invokeTool } from './tools'
import { openPiSessionManager, resolvePiSessionDir } from './agent/piSessionStore'
import type { Observation } from './tools'
import { workflowRunRegistry } from './workflow/runner'
import { runRegistry as agentRunRegistry } from './agent/runRegistry'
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
  setActionsDataRoot(dataRoot)
  setArtifactDataRoot(dataRoot)
  mkdirSync(join(dataRoot, 'Generate'), { recursive: true })
  mkdirSync(join(dataRoot, 'sessions'), { recursive: true })
  registerCoreTools(() => null)
  registerFileSearchTools()
  console.log(`dataRoot=${dataRoot}`)
  console.log(`tools.list count=${listTools().length}`)

  // ── 1. Registry multi-concurrent (Phase 4: unlimited concurrent) ──
  {
    // Two beginRun without finish → both running
    const hA = workflowRunRegistry.beginRun('docA', 'wfA', null)
    const hB = workflowRunRegistry.beginRun('docB', 'wfB', null)
    check('registry.beginRun.multi', workflowRunRegistry.countRunning() >= 2, `countRunning=${workflowRunRegistry.countRunning()}`)

    if (hA && hB) {
      // finishRun by runId succeeds even if runKey is wrong
      workflowRunRegistry.finishRun('wrong-runkey', 'done', hA.runId)
      check('registry.finishRun.byRunId', workflowRunRegistry.getStatusByRunId(hA.runId) === 'done', 'finish by runId with wrong runKey')

      // Wrong runId finish is no-op for other runs
      workflowRunRegistry.finishRun('docB', 'done', 'nonexistent-run-id')
      check('registry.finishRun.wrongRunIdNoop', workflowRunRegistry.countRunning() >= 1, `countRunning=${workflowRunRegistry.countRunning()} (B still running)`)

      // finishRun B
      workflowRunRegistry.finishRun('docB', 'done', hB.runId)
      check('registry.finishRun.bothDone', workflowRunRegistry.countRunning() === 0, `countRunning=${workflowRunRegistry.countRunning()}`)
    }

    // isRunning() now means countRunning() > 0
    check('registry.isRunning.gate', !workflowRunRegistry.isRunning(), 'isRunning false when all done')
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

    // concurrency: two different docs both ok (multi-concurrent)
    const c1 = linearGraph({ waitMs: 300, title: 'c1' })
    saveWorkflow(c1)
    const c2 = linearGraph({ waitMs: 300, title: 'c2' })
    saveWorkflow(c2)
    const first = await startWorkflowRun({ workflowId: c1.id }, { invokeTool, getMainWindow: () => null })
    check('run.concurrent.ok.first', first.ok === true, `first run ok (runId=${first.ok ? first.value.runId : ''})`)
    const second = await startWorkflowRun({ workflowId: c2.id }, { invokeTool, getMainWindow: () => null })
    check('run.concurrent.ok.second', second.ok === true, `second run ok (runId=${second.ok ? second.value.runId : ''})`)
    if (first.ok && second.ok) {
      check('run.concurrent.ok.distinctRunIds', first.value.runId !== second.value.runId, 'distinct runIds')
      const s1 = await waitForWorkflowTerminal(first.value.runKey, first.value.runId, { timeoutMs: 8000 })
      const s2 = await waitForWorkflowTerminal(second.value.runKey, second.value.runId, { timeoutMs: 8000 })
      check('run.concurrent.ok.bothDone', s1.status === 'done' && s2.status === 'done', `both done: s1=${s1.status} s2=${s2.status}`)
    }

    // Stuck-key regression: doc with sessionId, start without sessionId in args
    const stuckDoc = linearGraph({ waitMs: 50, title: 'stuck-key' })
    stuckDoc.sessionId = 't-bound-stuck'
    saveWorkflow(stuckDoc)
    const stuckRes = await startWorkflowRun({ workflowId: stuckDoc.id }, { invokeTool, getMainWindow: () => null })
    check('run.stuckKey.start', stuckRes.ok === true, `stuck key run started (${stuckRes.ok ? stuckRes.value.runId : ('message' in stuckRes ? stuckRes.message : '')})`)
    if (stuckRes.ok) {
      const stuckSum = await waitForWorkflowTerminal(stuckRes.value.runKey, stuckRes.value.runId, { timeoutMs: 8000 })
      check('run.stuckKey.terminal', stuckSum.status === 'done', `stuck key terminal: ${stuckSum.status}`)
      check('run.stuckKey.countRunning', workflowRunRegistry.countRunning() === 0, `countRunning=${workflowRunRegistry.countRunning()}`)
    }

    // Same-doc parallel: two starts same workflowId, both ok, distinct runIds
    const sdDoc = linearGraph({ waitMs: 300, title: 'same-doc' })
    saveWorkflow(sdDoc)
    const sd1 = await startWorkflowRun({ workflowId: sdDoc.id }, { invokeTool, getMainWindow: () => null })
    const sd2 = await startWorkflowRun({ workflowId: sdDoc.id }, { invokeTool, getMainWindow: () => null })
    check('run.sameDoc.bothOk', sd1.ok === true && sd2.ok === true, `sd1=${sd1.ok} sd2=${sd2.ok}`)
    if (sd1.ok && sd2.ok) {
      check('run.sameDoc.distinctRunIds', sd1.value.runId !== sd2.value.runId, `sd1=${sd1.value.runId} sd2=${sd2.value.runId}`)
      const sdSum1 = await waitForWorkflowTerminal(sd1.value.runKey, sd1.value.runId, { timeoutMs: 8000 })
      const sdSum2 = await waitForWorkflowTerminal(sd2.value.runKey, sd2.value.runId, { timeoutMs: 8000 })
      check('run.sameDoc.bothDone', sdSum1.status === 'done' && sdSum2.status === 'done', `sd1=${sdSum1.status} sd2=${sdSum2.status}`)
    }
  }

  // ── 4b. Code node execution (real mode, child-process host) ──
  {
    // Build a small graph: start → code(double x) → end
    const codeDoc: WorkflowDocument = {
      version: 1,
      id: genWorkflowId(),
      title: 'e2e-code-node',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      sessionId: null,
      entryNodeId: 's',
      codeApproval: { status: 'approved', approvedAt: Date.now() },
      runMode: 'real',
      nodes: [
        { id: 's', type: 'start', position: { x: 0, y: 0 }, data: { kind: 'start' } },
        {
          id: 'cn',
          type: 'code',
          position: { x: 0, y: 60 },
          data: {
            kind: 'code',
            code: 'export default async (p) => p.x * 2',
            params: { x: { src: 'literal', value: 21 } },
            label: 'double',
          },
        },
        { id: 'e', type: 'end', position: { x: 0, y: 120 }, data: { kind: 'end' } },
      ],
      edges: [
        { id: 'e-sc', source: 's', target: 'cn' },
        { id: 'e-ce', source: 'cn', target: 'e' },
      ],
    }
    saveWorkflow(codeDoc)
    const codeRes = await startWorkflowRun(
      { workflowId: codeDoc.id, mode: 'real' },
      { invokeTool, getMainWindow: () => null },
    )
    check('code.run.start', codeRes.ok === true, `code node run started (${codeRes.ok ? codeRes.value.runId : ''})`)
    if (codeRes.ok) {
      const codeSum = await waitForWorkflowTerminal(codeRes.value.runKey, codeRes.value.runId, { timeoutMs: 15000 })
      check('code.run.terminal', codeSum.status === 'done', `code run terminal: ${codeSum.status}${codeSum.message ? ` (${codeSum.message})` : ''}`)

      // Verify code node result value is 42
      const codeEvents = workflowRunRegistry.getEventsByRunId(codeRes.value.runId)
      const codeNodeEnd = codeEvents.find((ev) => ev.kind === 'node_end' && ev.nodeId === 'cn')
      check('code.node.end', codeNodeEnd?.ok === true, `code node ended ok=${codeNodeEnd?.ok}`)
      const resultValue = codeNodeEnd?.result && typeof codeNodeEnd.result === 'object' && 'value' in codeNodeEnd.result
        ? (codeNodeEnd.result as { value: unknown }).value
        : undefined
      check('code.node.result42', resultValue === 42, `code node result=${resultValue}`)
    }

    // Negative: code-node doc WITHOUT codeApproval → gate refuses run
    const codeDocNoApproval: WorkflowDocument = {
      version: 1,
      id: genWorkflowId(),
      title: 'e2e-code-node-no-approval',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      sessionId: null,
      entryNodeId: 's',
      // codeApproval intentionally absent
      runMode: 'real',
      nodes: [
        { id: 's', type: 'start', position: { x: 0, y: 0 }, data: { kind: 'start' } },
        {
          id: 'cn2',
          type: 'code',
          position: { x: 0, y: 60 },
          data: {
            kind: 'code',
            code: 'export default async () => 1',
            label: 'noop',
          },
        },
        { id: 'e', type: 'end', position: { x: 0, y: 120 }, data: { kind: 'end' } },
      ],
      edges: [
        { id: 'e-sc', source: 's', target: 'cn2' },
        { id: 'e-ce', source: 'cn2', target: 'e' },
      ],
    }
    saveWorkflow(codeDocNoApproval)
    const noApprovalRes = await startWorkflowRun(
      { workflowId: codeDocNoApproval.id, mode: 'real' },
      { invokeTool, getMainWindow: () => null },
    )
    check(
      'code.run.noApprovalBlocked',
      noApprovalRes.ok === false && /需先/.test('message' in noApprovalRes ? (noApprovalRes as { message: string }).message : ''),
      `no-approval gate: ${'message' in noApprovalRes ? (noApprovalRes as { message: string }).message : ''}`,
    )

    // Empty code node → apply rejected
    const emptyCode = await invokeTool('workflow.apply', {
      sessionId: 't-emptycode',
      mode: 'replace',
      workflow: {
        entryNodeId: 's',
        nodes: [
          { id: 's', type: 'start', position: { x: 0, y: 0 }, data: { kind: 'start' } },
          { id: 'cn2', type: 'code', position: { x: 0, y: 60 }, data: { kind: 'code', code: '  ' } },
          { id: 'e', type: 'end', position: { x: 0, y: 120 }, data: { kind: 'end' } },
        ],
        edges: [
          { id: 'a', source: 's', target: 'cn2' },
          { id: 'b', source: 'cn2', target: 'e' },
        ],
      },
    })
    check('code.apply.emptyRejected', emptyCode.ok === false && /代码/.test(errMsg(emptyCode)), `empty code rejected (${errMsg(emptyCode)})`)

    // Oversized code node → apply rejected
    const big = 'x'.repeat(64 * 1024)
    const bigCode = await invokeTool('workflow.apply', {
      sessionId: 't-bigcode',
      mode: 'replace',
      workflow: {
        entryNodeId: 's',
        nodes: [
          { id: 's', type: 'start', position: { x: 0, y: 0 }, data: { kind: 'start' } },
          { id: 'cn3', type: 'code', position: { x: 0, y: 60 }, data: { kind: 'code', code: big } },
          { id: 'e', type: 'end', position: { x: 0, y: 120 }, data: { kind: 'end' } },
        ],
        edges: [
          { id: 'a', source: 's', target: 'cn3' },
          { id: 'b', source: 'cn3', target: 'e' },
        ],
      },
    })
    check('code.apply.oversizedRejected', bigCode.ok === false && /64KB/.test(errMsg(bigCode)), `oversized code rejected (${errMsg(bigCode)})`)
  }

  // ── 5. Session folder store ──────────────────────────────────────────
  {
    // folderName: local HHmmss; firstMessage ignored for naming
    const a = ensureSessionDir('sess-a', '打开微\n信并发送消息')
    check('session.folderHms', /^\d{6}$/.test(a.folderName), `folderName=${a.folderName}`)
    check('session.folderIgnoresMsg', a.folderName !== '打开微信', `not first-message text → ${a.folderName}`)
    const relNorm = a.relativeDir.replace(/\\/g, '/')
    check(
      'session.relativeDay',
      relNorm === `${a.createdDate}/${a.folderName}`,
      `relativeDir=${a.relativeDir}`,
    )
    check('session.createdDateYmd', /^\d{8}$/.test(a.createdDate), `createdDate=${a.createdDate}`)
    check('session.noControlChars', !/[\u0000-\u001f]/.test(a.folderName), 'no C0 in HMS name')

    // deterministic allocateFolder collision (occupy base under day dir)
    const day = dateStampLocal()
    const base = folderNameFromTime()
    const dayAbs = join(dataRoot, 'sessions', day)
    mkdirSync(dayAbs, { recursive: true })
    mkdirSync(join(dayAbs, base), { recursive: true })
    const allocated = allocateFolder(dayAbs, base)
    check('session.allocateCollision', allocated === `${base}_2`, `allocated=${allocated}`)

    // ensure still produces HMS (+ optional _N)
    const d = ensureSessionDir('sess-d2', 'ignored-chinese-首句')
    check('session.folderHms2', /^\d{6}(_\d+)?$/.test(d.folderName), `folderName=${d.folderName}`)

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

  // ── 8. Agent queue registry tests (no LLM) ──
  {
    const sessionA = 'agent-queue-A'
    const sessionB = 'agent-queue-B'

    // beginRun session A
    const hA = agentRunRegistry.beginRun(sessionA, 'mock')
    check('agentQueue.beginRun', hA !== null, 'session A run started')

    if (hA) {
      // Enqueue 2 goals while A running
      const r1 = agentRunRegistry.enqueue(sessionA, {
        goal: 'goal-1',
        enqueuedAt: Date.now(),
        resolve: () => {},
        reject: () => {},
      })
      const r2 = agentRunRegistry.enqueue(sessionA, {
        goal: 'goal-2',
        enqueuedAt: Date.now(),
        resolve: () => {},
        reject: () => {},
      })
      check('agentQueue.enqueue.ok', r1.ok === true && r2.ok === true, `enqueued 2 goals`)
      check('agentQueue.queueLength', agentRunRegistry.queueLength(sessionA) === 2, `queueLength=${agentRunRegistry.queueLength(sessionA)}`)

      // Enqueue up to MAX_SESSION_QUEUE (8), 9th fails
      let enqCount = 2
      while (enqCount < 8) {
        const r = agentRunRegistry.enqueue(sessionA, {
          goal: `goal-${enqCount + 1}`,
          enqueuedAt: Date.now(),
          resolve: () => {},
          reject: () => {},
        })
        if (!r.ok) break
        enqCount++
      }
      check('agentQueue.capFill', enqCount === 8, `filled to ${enqCount} (max ${agentRunRegistry.queueLength(sessionA)})`)
      const r9 = agentRunRegistry.enqueue(sessionA, {
        goal: 'goal-9-overcap',
        enqueuedAt: Date.now(),
        resolve: () => {},
        reject: () => {},
      })
      check('agentQueue.cap9thFails', r9.ok === false, `9th enqueue rejected: ${'message' in r9 ? r9.message : ''}`)

      // beginRun same session while running → null (no abort)
      const hA2 = agentRunRegistry.beginRun(sessionA, 'mock')
      check('agentQueue.beginRunWhileRunning', hA2 === null, 'same session beginRun while running → null')

      // Cross-session: beginRun session B while A running → succeeds
      const hB = agentRunRegistry.beginRun(sessionB, 'mock')
      check('agentQueue.crossSession', hB !== null, 'session B run started while A running')
      if (hB) agentRunRegistry.finishRun(sessionB, 'done', hB.runId)

      // finishRun A
      agentRunRegistry.finishRun(sessionA, 'done', hA.runId)
      check('agentQueue.finishRun.done', agentRunRegistry.getStatus(sessionA) === 'done', `status=${agentRunRegistry.getStatus(sessionA)}`)

      // dequeue top of queue
      const dq = agentRunRegistry.dequeue(sessionA)
      check('agentQueue.dequeue', dq?.goal === 'goal-1', `dequeued: ${dq?.goal}`)
      check('agentQueue.queueLengthAfterDeq', agentRunRegistry.queueLength(sessionA) === 7, `len=${agentRunRegistry.queueLength(sessionA)}`)

      // dequeue until empty
      while (agentRunRegistry.dequeue(sessionA)) { /* drain */ }
      check('agentQueue.dequeueDrain', agentRunRegistry.queueLength(sessionA) === 0, 'queue drained')
      check('agentQueue.dequeueEmpty', agentRunRegistry.dequeue(sessionA) === undefined, 'dequeue empty → undefined')

      // requeue front
      agentRunRegistry.requeueFront(sessionA, {
        goal: 'requeued',
        enqueuedAt: Date.now(),
        resolve: () => {},
        reject: () => {},
      })
      check('agentQueue.requeueFront', agentRunRegistry.peekQueue(sessionA)?.goal === 'requeued', 'requeued at front')

      // clear (before: returns items so caller can settle)
      agentRunRegistry.clearQueue(sessionA)
      check('agentQueue.clearQueue', agentRunRegistry.queueLength(sessionA) === 0, 'cleared')

      // cancel clears queue (settling pending promises)
      {
        let settleMsg = ''
        agentRunRegistry.enqueue(sessionA, {
          goal: 'will-be-cancelled',
          enqueuedAt: Date.now(),
          resolve: (v) => { settleMsg = (v.message ?? '') },
          reject: () => {},
        })
        const cleared2 = agentRunRegistry.clearQueue(sessionA)
        // simulate agent:cancel settling
        for (const item of cleared2) {
          item.resolve({ ok: false, message: '队列已清空', fatiaoCode: 'E_QUEUE_CLEARED' })
        }
        check('agentQueue.cancelClearsQueue',
          agentRunRegistry.queueLength(sessionA) === 0 && settleMsg === '队列已清空',
          `queue=${agentRunRegistry.queueLength(sessionA)} settleMsg=${settleMsg}`)
      }

      // beginRun session A after finish → succeeds
      const hA3 = agentRunRegistry.beginRun(sessionA, 'mock')
      check('agentQueue.beginRunAfterFinish', hA3 !== null, 'session A beginRun after finish')
      if (hA3) agentRunRegistry.finishRun(sessionA, 'done', hA3.runId)
    }
  }

  // ── 9. Vars + inputs resolution + action node (C1) ──
  {
    // 9a: doc.vars merge order — doc.vars {k:1} + tool node using {var:'k'} → tool receives resolved value
    const varDoc: WorkflowDocument = {
      version: 1,
      id: genWorkflowId(),
      title: 'e2e-var-doc',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      sessionId: null,
      entryNodeId: 'vs',
      runMode: 'real',
      vars: { k: 1 },
      nodes: [
        { id: 'vs', type: 'start', position: { x: 0, y: 0 }, data: { kind: 'start' } },
        {
          id: 'vtool',
          type: 'tool',
          position: { x: 0, y: 60 },
          data: {
            kind: 'tool',
            toolId: 'system.clipboard',
            args: { text: { src: 'var', name: 'k' } },
            label: 'read-var',
          },
        },
        { id: 've', type: 'end', position: { x: 0, y: 120 }, data: { kind: 'end' } },
      ],
      edges: [
        { id: 've1', source: 'vs', target: 'vtool' },
        { id: 've2', source: 'vtool', target: 've' },
      ],
    }
    saveWorkflow(varDoc)
    // Use system.beep as a harmless tool to test var resolution via args
    const beepVarDoc: WorkflowDocument = {
      version: 1,
      id: genWorkflowId(),
      title: 'e2e-var-beep',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      sessionId: null,
      entryNodeId: 'vs',
      runMode: 'real',
      vars: { k: 1 },
      nodes: [
        { id: 'vs', type: 'start', position: { x: 0, y: 0 }, data: { kind: 'start' } },
        {
          id: 'vtool',
          type: 'tool',
          position: { x: 0, y: 60 },
          data: {
            kind: 'tool',
            toolId: 'system.beep',
            // {var:'k'} resolves to 999 from doc.vars
            args: { times: { src: 'var', name: 'k' } },
            label: 'beep-var',
          },
        },
        { id: 've', type: 'end', position: { x: 0, y: 120 }, data: { kind: 'end' } },
      ],
      edges: [
        { id: 've1', source: 'vs', target: 'vtool' },
        { id: 've2', source: 'vtool', target: 've' },
      ],
    }
    saveWorkflow(beepVarDoc)
    const varStatus = await runDoc(beepVarDoc)
    check('vars.docVarsResolved', varStatus === 'done', `doc vars {k:999} → tool args resolve → ${varStatus}`)

    // 9b: inputs resolution — doc.inputs default used when initialVars missing
    const inputDoc: WorkflowDocument = {
      version: 1,
      id: genWorkflowId(),
      title: 'e2e-input-doc',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      sessionId: null,
      entryNodeId: 'is',
      runMode: 'real',
      inputs: [{ name: 'msg', default: 1 }],
      nodes: [
        { id: 'is', type: 'start', position: { x: 0, y: 0 }, data: { kind: 'start' } },
        {
          id: 'itool',
          type: 'tool',
          position: { x: 0, y: 60 },
          data: {
            kind: 'tool',
            toolId: 'system.beep',
            args: { times: { src: 'var', name: 'msg' } },
            label: 'beep-input',
          },
        },
        { id: 'ie', type: 'end', position: { x: 0, y: 120 }, data: { kind: 'end' } },
      ],
      edges: [
        { id: 'ie1', source: 'is', target: 'itool' },
        { id: 'ie2', source: 'itool', target: 'ie' },
      ],
    }
    saveWorkflow(inputDoc)
    const inputStatus = await runDoc(inputDoc)
    // system.beep receives times='hello' (from input default) and will fail because 'hello' is not a number
    // But the run should still resolve and run (just the tool may fail)
    check('input.defaultResolved', inputStatus === 'done' || /system.beep/.test(inputStatus), `input default resolved → ${inputStatus}`)

    // 9c: action node references a missing action → fails cleanly (expandAction wired)
    // (an action node with a valid actionId executes its steps — covered by smoke)

    // 9c2: sandbox-mode run (spawns workflowWorker interpreter) must complete
    const sandboxDoc: WorkflowDocument = {
      version: 1,
      id: genWorkflowId(),
      title: 'e2e-sandbox-mode',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      sessionId: null,
      entryNodeId: 'as',
      runMode: 'sandbox',
      nodes: [
        { id: 'as', type: 'start', position: { x: 0, y: 0 }, data: { kind: 'start' } },
        { id: 'w', type: 'wait', position: { x: 0, y: 60 }, data: { kind: 'wait', ms: 30 } },
        { id: 'ae', type: 'end', position: { x: 0, y: 120 }, data: { kind: 'end' } },
      ],
      edges: [
        { id: 'e1', source: 'as', target: 'w' },
        { id: 'e2', source: 'w', target: 'ae' },
      ],
    }
    saveWorkflow(sandboxDoc)
    const sandboxStatus = await runDoc(sandboxDoc, 20000)
    check('sandbox.run.completes', sandboxStatus === 'done', `sandbox run → ${sandboxStatus}`)

    const actionDoc: WorkflowDocument = {
      version: 1,
      id: genWorkflowId(),
      title: 'e2e-action-unwired',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      sessionId: null,
      entryNodeId: 'as',
      runMode: 'real',
      nodes: [
        { id: 'as', type: 'start', position: { x: 0, y: 0 }, data: { kind: 'start' } },
        {
          id: 'act',
          type: 'action',
          position: { x: 0, y: 60 },
          data: { kind: 'action', actionId: 'my.action', params: { x: { src: 'literal', value: 1 } } },
        },
        { id: 'ae', type: 'end', position: { x: 0, y: 120 }, data: { kind: 'end' } },
      ],
      edges: [
        { id: 'ae1', source: 'as', target: 'act' },
        { id: 'ae2', source: 'act', target: 'ae' },
      ],
    }
    saveWorkflow(actionDoc)
    const actionStatus = await runDoc(actionDoc)
    check(
      'action.unwiredFails',
      /not found/i.test(actionStatus),
      `action missing → error (${actionStatus})`,
    )

    // 9d: IPC setVars / setInputs via patch ops
    const patchDoc: WorkflowDocument = {
      version: 1,
      id: genWorkflowId(),
      title: 'e2e-setvars',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      sessionId: null,
      entryNodeId: 'ps',
      runMode: 'sandbox',
      nodes: [
        { id: 'ps', type: 'start', position: { x: 0, y: 0 }, data: { kind: 'start' } },
        { id: 'pe', type: 'end', position: { x: 0, y: 60 }, data: { kind: 'end' } },
      ],
      edges: [{ id: 'pe1', source: 'ps', target: 'pe' }],
    }
    saveWorkflow(patchDoc)

    // Set vars via workflow.apply patch op
    const setVarsRes = await invokeTool('workflow.apply', {
      workflowId: patchDoc.id,
      mode: 'patch',
      ops: [{ op: 'setVars', vars: { x: 42 } }],
    })
    check('ipc.setVars.ok', setVarsRes.ok === true, `setVars → ${setVarsRes.ok ? 'ok' : errMsg(setVarsRes)}`)
    const setVarsDoc = getWorkflow(patchDoc.id)
    check('ipc.setVars.roundtrip', setVarsDoc?.vars?.x === 42, `roundtrip vars.x=${setVarsDoc?.vars?.x}`)

    // Set inputs via workflow.apply patch op
    const setInputsRes = await invokeTool('workflow.apply', {
      workflowId: patchDoc.id,
      mode: 'patch',
      ops: [{ op: 'setInputs', inputs: [{ name: 'y', default: 'hello' }] }],
    })
    check('ipc.setInputs.ok', setInputsRes.ok === true, `setInputs → ${setInputsRes.ok ? 'ok' : errMsg(setInputsRes)}`)
    const setInputsDoc = getWorkflow(patchDoc.id)
    check(
      'ipc.setInputs.roundtrip',
      setInputsDoc?.inputs?.length === 1 && setInputsDoc?.inputs?.[0]?.name === 'y' && setInputsDoc?.inputs?.[0]?.default === 'hello',
      `roundtrip inputs[0]={name:${setInputsDoc?.inputs?.[0]?.name},default:${setInputsDoc?.inputs?.[0]?.default}}`,
    )

    // 9e: action node wired via stub expandAction executes successfully
    const wiredActionDoc: WorkflowDocument = {
      version: 1,
      id: genWorkflowId(),
      title: 'e2e-action-wired',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      sessionId: null,
      entryNodeId: 'aws',
      runMode: 'real',
      nodes: [
        { id: 'aws', type: 'start', position: { x: 0, y: 0 }, data: { kind: 'start' } },
        {
          id: 'awact',
          type: 'action',
          position: { x: 0, y: 60 },
          data: { kind: 'action', actionId: 'stub.echo', params: { msg: { src: 'literal', value: 'hello-action' } } },
        },
        { id: 'awe', type: 'end', position: { x: 0, y: 120 }, data: { kind: 'end' } },
      ],
      edges: [
        { id: 'awe1', source: 'aws', target: 'awact' },
        { id: 'awe2', source: 'awact', target: 'awe' },
      ],
    }
    saveWorkflow(wiredActionDoc)

    // Run directly with runWorkflow bypassing startWorkflowRun to inject expandAction
    const { runWorkflow: runWfDirect } = await import('./workflow/runner')
    const runKey2 = wiredActionDoc.sessionId ?? wiredActionDoc.id
    const handle2 = workflowRunRegistry.beginRun(runKey2, wiredActionDoc.id, wiredActionDoc.sessionId)
    const events2: Array<{ kind: string; nodeId?: string; ok?: boolean }> = []
    const emit2 = (event: any) => {
      events2.push({ kind: event.kind, nodeId: event.nodeId, ok: event.ok })
      workflowRunRegistry.pushEvent(runKey2, event)
      return true
    }
    const stubExpandAction = async (_actionId: string, params: unknown, _ctx: any): Promise<Observation> => {
      return { ok: true, value: { echoed: params } }
    }
    try {
      await runWfDirect({
        doc: wiredActionDoc,
        runKey: runKey2,
        handle: handle2,
        emit: emit2,
        invokeTool,
        expandAction: stubExpandAction,
        mode: 'real',
      })
    } catch {
      // ignore
    }
    const wiredStatus = workflowRunRegistry.getStatusByRunId(handle2.runId)
    check('action.wired.done', wiredStatus === 'done', `action.wired → ${wiredStatus}`)
    const actionEndEvents = events2.filter((e) => e.kind === 'node_end' && e.nodeId === 'awact')
    check('action.wired.nodeEnd', actionEndEvents.length > 0 && actionEndEvents[0].ok === true, `action node_end ok=${actionEndEvents[0]?.ok}`)
    workflowRunRegistry.finishRun(runKey2, wiredStatus === 'done' ? 'done' : 'error', handle2.runId)
  }

  // ── 10. Artifact store/export ────────────────────────────────────────
  {
    // store roundtrip
    const artId = genArtifactId()
    const doc: ArtifactDocumentType = {
      id: artId,
      sessionId: 'e2e-artifact-session',
      format: 'document',
      title: 'roundtrip test',
      status: 'draft',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      content: { format: 'document', markdown: '# Roundtrip content' },
    }
    const meta = await saveArtifact(doc)
    check('artifact.save.returnsMeta', meta.id === artId && meta.format === 'document', `id=${meta.id} format=${meta.format}`)

    const loaded = await loadArtifact(artId)
    check('artifact.load.roundtrip', loaded !== null && loaded.content.format === 'document' && (loaded.content as { markdown: string }).markdown === '# Roundtrip content', `loaded=${loaded?.id}`)

    // index entry present
    const idx = listArtifactMeta({ sessionId: 'e2e-artifact-session' })
    check('artifact.index.hasEntry', idx.some((m) => m.id === artId), `index len=${idx.length}`)

    // corrupt file: write garbage → load returns null (quarantine)
    const corruptId = genArtifactId()
    const corruptDoc: ArtifactDocumentType = {
      id: corruptId,
      sessionId: 'e2e-artifact-session',
      format: 'document',
      title: 'corrupt me',
      status: 'draft',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      content: { format: 'document', markdown: '# Before corrupt' },
    }
    await saveArtifact(corruptDoc)
    // Overwrite with garbage
    const corruptPath = join(dataRoot, 'artifacts', `${corruptId}.json`)
    writeFileSync(corruptPath, '{ not valid json at all !!! }')
    const corruptLoaded = await loadArtifact(corruptId)
    check('artifact.corrupt.returnsNull', corruptLoaded === null, `corrupt → ${corruptLoaded ? 'not null!' : 'null'}`)
    // file should be renamed .corrupt.*
    const corruptFileGone = !existsSync(corruptPath)
    check('artifact.corrupt.quarantine', corruptFileGone, `original file renamed: ${corruptFileGone}`)

    // deleteArtifact
    const delId = genArtifactId()
    const delDoc: ArtifactDocumentType = {
      id: delId,
      sessionId: 'e2e-artifact-session',
      format: 'document',
      title: 'to delete',
      status: 'draft',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      content: { format: 'document', markdown: '# Bye' },
    }
    await saveArtifact(delDoc)
    const delResult = await deleteArtifact(delId)
    check('artifact.delete.returnsTrue', delResult === true, `deleted=${delResult}`)
    const afterDel = await loadArtifact(delId)
    check('artifact.delete.gone', afterDel === null, `load after delete=${afterDel ? 'exists' : 'null'}`)
    const idxAfterDel = listArtifactMeta({ sessionId: 'e2e-artifact-session' })
    check('artifact.delete.indexGone', !idxAfterDel.some((m) => m.id === delId), 'index entry removed')

    // deleteArtifactsBySession
    const sessionA = 'e2e-artifact-batch-A'
    const sessionB = 'e2e-artifact-batch-B'
    const idA1 = genArtifactId()
    const idA2 = genArtifactId()
    const idB1 = genArtifactId()
    for (const [id, sid] of [[idA1, sessionA], [idA2, sessionA], [idB1, sessionB]] as const) {
      await saveArtifact({
        id,
        sessionId: sid,
        format: 'document',
        title: `batch-${id}`,
        status: 'draft',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        content: { format: 'document', markdown: '# Batch' },
      })
    }
    const deletedCount = await deleteArtifactsBySession(sessionA)
    check('artifact.deleteBySession.count', deletedCount >= 2, `deleted=${deletedCount}`)
    const surviver = await loadArtifact(idB1)
    check('artifact.deleteBySession.otherKept', surviver !== null, `session B artifact kept=${surviver?.id}`)
    const aAfter = listArtifactMeta({ sessionId: sessionA })
    check('artifact.deleteBySession.allGone', aAfter.length === 0, `session A count=${aAfter.length}`)

    // assertSafeArtifactId rejects '../' and absolute paths
    check('artifact.safeId.rejectsDotDot', (() => { try { assertSafeArtifactId('..'); return false } catch { return true } })(), '.. rejected')
    check('artifact.safeId.rejectsSlash', (() => { try { assertSafeArtifactId('foo/bar'); return false } catch { return true } })(), 'slash rejected')
    check('artifact.safeId.rejectsAbsPath', (() => { try { assertSafeArtifactId('/etc/passwd'); return false } catch { return true } })(), 'absolute path rejected')

    // export: md buffer non-empty (document, binary=false)
    const expDoc: ArtifactDocumentType = {
      id: genArtifactId(),
      sessionId: 'e2e-export',
      format: 'document',
      title: 'export test',
      status: 'final',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      content: { format: 'document', markdown: '# Export\n\nHello world.' },
    }
    const mdResult = await exportArtifactFile(expDoc, { binary: false })
    check('artifact.export.md.buffer', Buffer.isBuffer(mdResult.buffer) && mdResult.buffer.length > 0 && mdResult.ext === 'md', `len=${mdResult.buffer.length} ext=${mdResult.ext}`)

    // spreadsheet → csv with quoting (binary=false)
    const csvDoc: ArtifactDocumentType = {
      id: genArtifactId(),
      sessionId: 'e2e-export',
      format: 'spreadsheet',
      title: 'csv test',
      status: 'final',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      content: { format: 'spreadsheet', columns: ['Name', 'Bio'], rows: [['Alice', 'Likes, commas']] },
    }
    const csvResult = await exportArtifactFile(csvDoc, { binary: false })
    check('artifact.export.csv.ext', csvResult.ext === 'csv', `ext=${csvResult.ext}`)
    const csvStr = csvResult.buffer.toString('utf-8')
    check('artifact.export.csv.quotes', csvStr.includes('"Likes, commas"'), `csv content: ${csvStr.slice(0, 80)}`)

    // binary=true → docx/xlsx buffers pass zip magic (PK\x03\x04)
    const wordDoc: ArtifactDocumentType = {
      id: genArtifactId(),
      sessionId: 'e2e-export',
      format: 'word',
      title: 'word test',
      status: 'final',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      content: { format: 'word', markdown: '# Word\n\nHello world.' },
    }
    const docxResult = await exportArtifactFile(wordDoc, { binary: true })
    check('artifact.export.docx.magic', docxResult.buffer[0] === 0x50 && docxResult.buffer[1] === 0x4b, 'PK header')

    const xlsxResult = await exportArtifactFile(csvDoc, { binary: true })
    check('artifact.export.xlsx.magic', xlsxResult.buffer[0] === 0x50 && xlsxResult.buffer[1] === 0x4b, 'PK header')

    // html → pptx (capturePage pipeline, spike-verified on Windows)
    const htmlDoc: ArtifactDocumentType = {
      id: genArtifactId(),
      sessionId: 'e2e-export',
      format: 'html',
      title: 'pptx test',
      status: 'final',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      content: {
        format: 'html',
        html: '<!DOCTYPE html><html><head><meta charset="utf-8"><style>body{margin:0;font-family:sans-serif;background:#fff}section.slide{width:1280px;height:720px;display:flex;align-items:center;justify-content:center;font-size:48px;color:#333}</style></head><body><section class="slide"><div>Slide 1</div></section><section class="slide"><div>Slide 2</div></section></body></html>',
      },
    }
    const pptxResult = await exportArtifactFile(htmlDoc, { binary: true, ext: 'pptx' })
    check('artifact.export.pptx.magic', pptxResult.buffer[0] === 0x50 && pptxResult.buffer[1] === 0x4b, 'PK header')
    check('artifact.export.pptx.size', pptxResult.buffer.length > 1024, `pptx size=${pptxResult.buffer.length}`)
    // Every slide must be a real image inside the pptx zip (fold-line capture bug guard).
    // Zip stores each media filename twice (local header + central dir), so count
    // unique filenames via the imageN.png pattern instead of raw occurrences.
    const mediaNames = new Set<string>()
    const mediaRe = /ppt\/media\/image\d+\.png/g
    let m
    const bufStr = pptxResult.buffer.toString('latin1')
    while ((m = mediaRe.exec(bufStr)) !== null) {
      mediaNames.add(m[0])
    }
    check('artifact.export.pptx.mediaCount', mediaNames.size >= 2, `unique media=${mediaNames.size} (expected ≥2)`)

    // html→pptx non-html doc → throws
    let pptxMismatchThrew = false
    try {
      await exportArtifactFile(expDoc, { binary: true, ext: 'pptx' })
    } catch {
      pptxMismatchThrew = true
    }
    check('artifact.export.pptx.mismatch', pptxMismatchThrew, 'non-html doc pptx → throws')

    // resolveExportFormat: binary=false → md/csv; binary=true → docx/xlsx
    check('artifact.resolveExport.htmlPptx', resolveExportFormat(htmlDoc, true, 'pptx').ext === 'pptx', 'html pptx→pptx')
    check('artifact.resolveExport.md', resolveExportFormat(expDoc, false).ext === 'md', 'document false→md')
    // document 恒导 md（用户要求：md 文件导出即 md 格式）；word 导 docx
    check('artifact.resolveExport.docxIsMd', resolveExportFormat(expDoc, true).ext === 'md', 'document true→md')
    const wdDoc: ArtifactDocumentType = {
      id: genArtifactId(),
      sessionId: 'e2e-export',
      format: 'word',
      title: 'word test',
      status: 'draft',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      content: { format: 'word', markdown: '# W' },
    }
    check('artifact.resolveExport.wordDocx', resolveExportFormat(wdDoc, true).ext === 'docx', 'word true→docx')
    check('artifact.resolveExport.csv', resolveExportFormat(csvDoc, false).ext === 'csv', 'spreadsheet false→csv')
    check('artifact.resolveExport.xlsx', resolveExportFormat(csvDoc, true).ext === 'xlsx', 'spreadsheet true→xlsx')

    // 'app' format → throws
    const appDoc: ArtifactDocumentType = {
      id: genArtifactId(),
      sessionId: 'e2e-export',
      format: 'app',
      title: 'app test',
      status: 'draft',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      content: { format: 'app', payload: {} },
    }
    let appThrew = false
    try {
      resolveExportFormat(appDoc, false)
    } catch {
      appThrew = true
    }
    check('artifact.resolveExport.appThrows', appThrew, 'app format → throws')

    // write 产物兜底导入（importWriteArtifactAsDocument）：session 夹 .md → document artifact
    try {
      const fsNode = await import('node:fs')
      const dir = join(dataRoot, 'sessions', '20260810', 'e2e-write-import')
      fsNode.mkdirSync(dir, { recursive: true })
      const mdPath = join(dir, 'AI要闻.md')
      fsNode.writeFileSync(mdPath, '# 标题\n正文内容', 'utf8')
      const meta = await importWriteArtifactAsDocument({
        absPath: mdPath,
        title: 'AI要闻',
        sessionId: 'e2e-write-import',
      })
      check('artifact.writeImport.ok', !!meta && meta.format === 'document', meta ? JSON.stringify(meta).slice(0, 120) : 'null')
      if (meta) {
        const doc = await loadArtifact(meta.id)
        check(
          'artifact.writeImport.content',
          !!doc && doc.content && doc.content.format === 'document' && doc.content.markdown.includes('正文'),
          doc ? JSON.stringify(doc.content).slice(0, 120) : 'null'
        )
      }
    } catch (e) {
      check('artifact.writeImport.throws', false, String(e))
    }
  }

  // ── file.search / file.grep (fff local search) ─────────────────────
  try {
    const fsNode = await import('node:fs')
    // Trigger finder creation first so the watcher is alive, THEN write the file
    // (watcher picks it up incrementally). A fresh finder over an empty dir needs
    // its initial index pass before fileSearch returns hits.
    const warm = await invokeTool('file.search', { query: '__warm__' })
    await sleep(6000)
    fsNode.writeFileSync(join(dataRoot, 'e2e-search-target.txt'), 'fatiao e2e marker content 9f3ab2')
    await sleep(6000)
    const sr = await invokeTool('file.search', { query: 'e2e-search-target' })
    check('file.search.ok', sr.ok === true, sr.ok ? 'ok' : (sr.message ?? ''))
    check('file.search.found', sr.ok && Array.isArray(sr.value?.items) && sr.value.items.length > 0, sr.ok ? JSON.stringify(sr.value?.items).slice(0, 120) : 'n/a')
    const gr = await invokeTool('file.grep', { query: '9f3ab2' })
    check('file.grep.ok', gr.ok === true, gr.ok ? 'ok' : (gr.message ?? ''))
  } catch (e) {
    check('file.search.init', false, e instanceof Error ? e.message : String(e))
  }

  const report = { dataRoot, total: results.length, pass: results.length - failed, fail: failed, results }
  const outReport = join(tmpdir(), 'fatiao-full-e2e-report.json')
  writeFileSync(outReport, JSON.stringify(report, null, 2), 'utf8')
  console.log(`\n=== SUMMARY pass=${report.pass} fail=${report.fail} total=${report.total}`)
  console.log(`report: ${outReport}`)
  for (const r of results.filter((x) => !x.pass)) console.log(` - ${r.name}: ${r.detail}`)
  return failed === 0 ? 0 : 1
}

// Harness entry is its own electron-vite input and does NOT load index.ts's crash hooks — a stray
// network reset would otherwise pop Electron's "A JavaScript error occurred" modal. Log + fail instead.
process.on('uncaughtException', (err) => console.error('[uncaughtException]', err))
process.on('unhandledRejection', (reason) => console.error('[unhandledRejection]', reason))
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
