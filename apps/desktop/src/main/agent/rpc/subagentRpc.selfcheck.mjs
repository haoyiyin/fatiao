/**
 * Source invariants: subagent always-RPC + same sandbox wrap as parent.
 * Run: node apps/desktop/src/main/agent/rpc/subagentRpc.selfcheck.mjs
 */
import { readFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'

const here = dirname(fileURLToPath(import.meta.url))
function findRepoRoot(start) {
  let dir = start
  for (let i = 0; i < 8; i++) {
    try {
      readFileSync(join(dir, 'AGENTS.md'), 'utf8')
      return dir
    } catch {
      dir = join(dir, '..')
    }
  }
  throw new Error('AGENTS.md not found above ' + start)
}
const root = findRepoRoot(here)
const read = (rel) => readFileSync(join(here, rel), 'utf8')
const readRepo = (rel) => readFileSync(join(root, rel), 'utf8')

let failed = 0
function check(cond, label) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

const bridge = read('rpcToolBridge.ts')
const session = read('rpcSession.ts')
const host = read('rpcHost.ts')
const memoryLearn = read('rpcMemoryLearn.ts')
const cards = read('rpcHostCards.ts')
const spawn = read('rpcSpawn.ts')
const pool = read('parentRpcPool.ts')
const childSession = read(join('..', 'subagent', 'childSession.ts'))
const hostRunner = read(join('..', 'sandbox', 'hostRunner.ts'))
const agentIpc = read(join('..', '..', 'agentIpc.ts'))
const agentsMd = readRepo('AGENTS.md')

// 1. Child catalog path exists; hello construction for child omits Agent trio + ask_user.
check(/catalog\s*!==\s*'child'/.test(bridge), 'child-catalog gate exists (catalog !== child)')
const parentOnly = bridge.match(/if\s*\(\s*opts\.catalog\s*!==\s*'child'\s*\)\s*\{[\s\S]*?\n  \}/)
check(!!parentOnly, 'parent-only hello block found')
check(parentOnly[0].includes('Agent'), 'parent hello includes Agent')
check(parentOnly[0].includes('ask_user_question') || parentOnly[0].includes('ASK_USER_QUESTION_TOOL_NAME'),
  'parent hello includes ask_user_question')
check(parentOnly[0].includes('get_subagent_result'), 'parent hello includes get_subagent_result')
check(parentOnly[0].includes('steer_subagent'), 'parent hello includes steer_subagent')
const outside = bridge.replace(parentOnly[0], '')
check(!/name:\s*'Agent'/.test(outside), 'Agent not in child/default builder outside parent block')
check(!/name:\s*'get_subagent_result'/.test(outside), 'get_subagent_result not outside parent block')
check(!/name:\s*'steer_subagent'/.test(outside), 'steer_subagent not outside parent block')

// 2. Parent hello includes Agent + ask_user (covered above) — also the catalog default.
check(/catalog\?:\s*'parent'\s*\|\s*'child'/.test(bridge), 'startRpcToolBridge accepts catalog parent|child')

// 3. rpcSession live handle
check(/type:\s*'steer'/.test(session), 'rpcSession sends type steer')
check(/type:\s*'abort'/.test(session), 'rpcSession sends type abort')
check(!/createAgentSession/.test(session), 'rpcSession has no createAgentSession')
check(!/runViaRpc/.test(session), 'rpcSession has no runViaRpc')
check(!/RpcClient/.test(session), 'rpcSession has no RpcClient')
check(/catalog:\s*'child'/.test(session), 'rpcSession spawnRpcChild catalog child')
check(/wrapRunId:\s*opts\.agentId/.test(session), 'rpcSession wrapRunId is agentId')
check(!/CHILD_SYSTEM_PROMPT/.test(session) && !/Do not spawn further subagents/.test(session),
  'rpcSession does not prepend CHILD_SYSTEM_PROMPT to user prompt')
const toolsExt = read(join('..', 'sandbox', 'rpcToolsExt.ts'))
check(/CHILD_SYSTEM_PROMPT/.test(toolsExt), 'rpcToolsExt owns CHILD_SYSTEM_PROMPT')
check(/before_agent_start/.test(toolsExt), 'rpcToolsExt hooks before_agent_start')
check(/createBashWithHardTimeout/.test(toolsExt), 'rpcToolsExt wraps bash with hard timeout')
check(/agent_settled/.test(session) && /Do NOT kill here/.test(session),
  'rpcSession does not kill on agent_settled')

// Slice: child rpcSession maps message_end stopReason → three-way agent_settled
check(/raw\.type === 'message_end'/.test(session) && /raw\.message\.stopReason/.test(session),
  'rpcSession captures message_end stopReason')
const settledBranch = session.match(/if\s*\(\s*f\.type\s*===\s*'agent_settled'\s*\)\s*\{[\s\S]*?\n    \}/)
check(!!settledBranch, 'rpcSession agent_settled branch found')
check(!!settledBranch && /'cancelled'/.test(settledBranch[0]),
  'rpcSession agent_settled maps aborted to cancelled')
check(!!settledBranch && /lastErrorMessage/.test(settledBranch[0]) && /'model error'/.test(settledBranch[0]),
  'rpcSession agent_settled maps error to lastErrorMessage or model error')

// 4. childSession product vs factories
check(/if\s*\(\s*!opts\.extensionFactories\s*\)/.test(childSession), 'product branch gated on !extensionFactories')
check(/spawnRpcSession/.test(childSession), 'product path calls spawnRpcSession')
check(/createAgentSession/.test(childSession), 'factories arm still has createAgentSession')
check(!/RpcClient\.start/.test(childSession), 'childSession has no RpcClient.start')
check(!/runViaRpc\(/.test(childSession), 'childSession has no runViaRpc(')

// 5. agentIpc begin + drain-before-endApproval
check(/beginSubagentRunContext/.test(agentIpc), 'agentIpc begins subagent run context')
const finallyBlock = agentIpc.match(/await cancelAndDrainSubagents[\s\S]*?endApprovalRunContext/)
check(!!finallyBlock, 'cancelAndDrainSubagents appears before endApprovalRunContext')
check(/endSubagentRunContext/.test(agentIpc), 'agentIpc ends subagent run context')

// 6. rpcHost pools all children (sandboxed + unsandboxed) via parentRpcPool
check(/attachAndRun/.test(host), 'rpcHost still has attachAndRun')
check(/parentRpcPool/.test(host), 'rpcHost imports/uses parentRpcPool')
check(/sandbox:\s*opts\.sandbox\s*===\s*true/.test(pool) && /live\.sandbox\s*===\s*id\.sandbox/.test(pool),
  'pool identity includes sandbox')
const rvStart = host.indexOf('function runViaRpc')
const rvEnd = host.indexOf('function attachAndRun', rvStart)
const rvBody = rvStart > -1 && rvEnd > rvStart ? host.slice(rvStart, rvEnd) : ''
check(!!rvBody, 'runViaRpc body found')
check(!/if\s*\(\s*opts\.sandbox\s*===\s*true\s*\)/.test(rvBody), 'runViaRpc has no sandbox one-shot block')
const rvG = rvBody.indexOf('get(')
const rvB = rvBody.indexOf('bindRun')
const rvA = rvBody.indexOf('attachAndRun')
const rvR = rvBody.indexOf('release(')
const rvD = rvBody.indexOf('dispose(')
check(rvG > -1 && rvB > rvG && rvA > rvB && rvR > rvA && rvD > rvA,
  'runViaRpc: get( then bindRun then attachAndRun then release(/dispose(')
check(!/terminateIo/.test(rvBody), 'terminateIo NOT in runViaRpc body')
check(/bindRun/.test(rvBody), 'runViaRpc rebinds bridge via bindRun')
check(/terminateIo/.test(pool), 'terminateIo still in parentRpcPool dispose')
check(/8 \* 60 \* 1000|8 \* 60/.test(pool), 'parentRpcPool has 8min idle TTL')
check(/resolveEnabledSkillPaths/.test(pool), 'parentRpcPool keys identity on enabled skill paths')
check(/getMainSettings/.test(pool) && /agentMemory/.test(pool) && /agentSelfImprove/.test(pool),
  'parentRpcPool keys identity on agentMemory/agentSelfImprove')
const hostLines = host.split(/\r?\n/).length
check(hostLines < 800, `rpcHost.ts < 800 LoC (got ${hostLines})`)
check(/spawnRpcChild/.test(pool), 'parentRpcPool spawnFresh uses spawnRpcChild')

// 7. hostRunner Agent trio gated
check(/allowSubagentTools/.test(hostRunner), 'handleHostToolCall accepts allowSubagentTools')
check(/allowSubagentTools\s*!==\s*true/.test(hostRunner), 'Agent trio rejected unless allowSubagentTools')
check(/allowAskUser\s*===\s*false/.test(hostRunner), 'ask_user rejected when allowAskUser false')
check(/allowAskUser:\s*opts\.catalog\s*!==\s*'child'/.test(bridge), 'child catalog sets allowAskUser false')
check(/AGENT_TOOL_NAME/.test(hostRunner) && /GET_SUBAGENT_RESULT_TOOL_NAME/.test(hostRunner),
  'hostRunner matches Agent trio names')
check(/parentExtHelloTools/.test(bridge), 'parent hello pushes parentExtHelloTools')
check(/catalog !== 'child'[\s\S]*parentExtHelloTools/.test(bridge.replace(/\r/g, '')),
  'parentExtHelloTools sits inside catalog !== child')
check(/allowHostExt:\s*opts\.catalog\s*!==\s*'child'/.test(bridge), 'child catalog sets allowHostExt false')
check(/allowHostExt\s*===\s*false/.test(hostRunner), 'host-ext rejected when allowHostExt false')
check(/isHostExtToolName/.test(hostRunner) && /executeHostExtTool/.test(hostRunner),
  'hostRunner dispatches host-ext tools')
check(/createRpcMemoryLearn/.test(host), 'rpcHost wires createRpcMemoryLearn')
check(/createRpcHostCards/.test(host) && /rpcHostCards/.test(host),
  'rpcHost imports createRpcHostCards')
check(/artifact\.create/.test(cards), 'rpcHostCards emits fake artifact.create tool_end')
check(!/createBashWithHardTimeout/.test(host),
  'rpcHost does not reference createBashWithHardTimeout')
check(/resetMemoryLearn/.test(memoryLearn) && /runEndLearn/.test(memoryLearn),
  'rpcMemoryLearn calls resetMemoryLearn + runEndLearn')
check(/learn\?\.beforePrompt/.test(host) || /learn\.beforePrompt/.test(host),
  'rpcHost calls learn.beforePrompt before prompt')
check(/learn\.finish/.test(host), 'rpcHost awaits learn.finish before resolve')
check(/beginTodoRunContext/.test(agentIpc), 'agentIpc begins todo run context')
check(/endTodoRunContext/.test(agentIpc), 'agentIpc ends todo run context')

// 8. no rollback flag / no RpcClient.start / no workflow resurrection
check(!/agentRpc/.test(host + spawn + session + agentIpc), 'no agentRpc flag in rpc/agentIpc')
check(!/\bnew RpcClient\b/.test(host + spawn + session + pool) && !/import\s*\{[^}]*RpcClient/.test(host + spawn + session + pool),
  'no RpcClient import/construct in rpc layer')
const hostPoolNoComments = (host + pool).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
check(!/createAgentSession/.test(hostPoolNoComments), 'no createAgentSession in rpcHost/pool')
check(!/FlowEditor|@xyflow|workflow\.apply/.test(host + spawn + session + agentIpc),
  'no workflow/FlowEditor resurrection')

// spawn contract
check(/wrapRunId\s*\?\?\s*opts\.runId/.test(spawn) || /wrapRunId\s*=\s*opts\.wrapRunId\s*\?\?\s*opts\.runId/.test(spawn),
  'spawnRpcChild wrapRunId defaults to runId')
check(/catalog:\s*opts\.catalog\s*\?\?\s*'parent'/.test(spawn), 'spawnRpcChild forwards catalog default parent')

// AGENTS.md Mode / Subagents
check(/始终 RPC|own RPC|子也始终 RPC/.test(agentsMd), 'AGENTS.md mentions subagent always-RPC')
check(/subagentRpc\.selfcheck/.test(agentsMd), 'AGENTS.md points at subagentRpc.selfcheck')
check(/rpcHostExt/.test(agentsMd) && /handleHostToolCall/.test(agentsMd),
  'AGENTS.md documents host-bridged parent-ext tools')

// leftover in-process runtime must be gone
check(!/runPiGoalSandboxed/.test(hostRunner + host + spawn + agentIpc),
  'no runPiGoalSandboxed leftover')
check(!/agentWorker\.js/.test(hostRunner + host + spawn + agentIpc + bridge),
  'no agentWorker.js string in rpc/host/ipc')
check(/parentExtHelloTools/.test(parentOnly[0]),
  'parent hello advertises ext tools via parentExtHelloTools')
check(!/name:\s*'todo'/.test(outside) && !/name:\s*'memory'/.test(outside) && !/name:\s*'harness_list'/.test(outside),
  'child/outside builder has no todo/memory/harness names')

// Slice: skill parity + env stamping in both spawn arms
check(/\[--no-skills\]|'--no-skills'/.test(spawn), 'spawn passes --no-skills as real argv')
check(/\[--skill\]|'--skill'/.test(spawn), 'spawn passes --skill (singular) as real argv')
check(!/'--skills'/.test(spawn), 'spawn does not pass unknown --skills flag')
check(/resolveEnabledSkillPaths/.test(spawn), 'rpcSpawn imports/calls resolveEnabledSkillPaths')
check(/FATIAO_FS_ROOTS[\s\S]{0,400}?evolution', 'skills'/.test(spawn),
  'evolution/skills inside FATIAO_FS_ROOTS')
check(/for\s*\(\s*const\s+dir\s+of\s+\[[^\]]*evolutionSkillsDir/.test(spawn),
  'evolution skills dir low-IL labeled')
check(/agentSessionsDir/.test(spawn) && /join\(agentDirPath, 'sessions'\)/.test(spawn),
  'agent/sessions Low-IL labeled so sandboxed JSONL writes succeed')
check(/FATIAO_RPC_CATALOG:\s*opts\.catalog/.test(spawn), 'FATIAO_RPC_CATALOG stamped in both spawn arms')
check(/FATIAO_AGENT_MEMORY:\s*settings\.agentMemory/.test(spawn), 'FATIAO_AGENT_MEMORY stamped')
check(/FATIAO_AGENT_SELF_IMPROVE:\s*settings\.agentSelfImprove/.test(spawn), 'FATIAO_AGENT_SELF_IMPROVE stamped')
check(/FATIAO_RPC_KBS:\s*JSON\.stringify\(opts\.kbs/.test(spawn), 'FATIAO_RPC_KBS stamped')
check(/function\s+rpcCliFlags/.test(spawn), 'rpcCliFlags helper shared by both arms')
check(/kbs:\s*opts\.kbs/.test(host), 'rpcHost forwards kbs into spawn opts')
check(/stopReason\?:\s*string/.test(host), 'RpcRunResult carries stopReason')
check(/type === 'message_end'/.test(host) || /type === "message_end"/.test(host) || /raw\?\.type === 'message_end'/.test(host),
  'rpcHost captures message_end stopReason')
check(/stopReason === 'aborted'/.test(agentIpc), 'agentIpc cancelled on stopReason aborted')
check(/stopReason === 'error'/.test(agentIpc), 'agentIpc error on stopReason error')

// Slice: skip bridged/HITL frames + fromApiToolName mapping in rpcHost
check(/fromApiToolName\(evt\.toolName\)/.test(host), 'rpcHost maps leftover tool names via fromApiToolName')
check(/function\s+shouldSkipPiToolFrame/.test(host) && /shouldSkipPiToolFrame\(evt\.toolName\)/.test(host),
  'shouldSkipPiToolFrame defined and invoked on evt.toolName')
check(/listBridgedToolNames/.test(host), 'rpcHost references listBridgedToolNames')
const skipHelper = host.match(/function\s+shouldSkipPiToolFrame[\s\S]*?\n\}/)
check(!!skipHelper, 'shouldSkipPiToolFrame body found')
check(!!skipHelper && /ASK_USER_QUESTION_TOOL_NAME/.test(skipHelper[0]),
  'skip helper uses ASK_USER_QUESTION_TOOL_NAME')
check(!!skipHelper && /isSubagentToolName/.test(skipHelper[0]), 'skip helper uses isSubagentToolName')
check(!!skipHelper && /isHostExtToolName/.test(skipHelper[0]), 'skip helper uses isHostExtToolName')

// Slice: piSessionStore is a 5-line helper; fork failures warn (fail-open)
const store = read(join('..', 'piSessionStore.ts'))
check(/function\s+resolvePiSessionDir/.test(store), 'piSessionStore still exports resolvePiSessionDir')
check(!/openPiSessionManager/.test(store), 'piSessionStore has no openPiSessionManager')
check(!/findLastUserEntryParentId/.test(store), 'piSessionStore has no findLastUserEntryParentId')
check(!/\bLastUserEntry\b/.test(store), 'piSessionStore has no LastUserEntry')
check(/fork failed runId=\$\{opts\.runId\}/.test(host), 'rpcHost fork catch warns with opts.runId')

// Slice: hostBridge asar-safe packaged probes
const hostBridge = read('hostBridge.ts')
const ebYml = readRepo('apps/desktop/electron-builder.yml')
check(/isAsarInternal/.test(hostBridge), 'hostBridge defines isAsarInternal')
check(!/unverified/.test(hostBridge), 'hostBridge comment no longer says unverified')
check(/packaged smoke (test )?(still )?required/i.test(hostBridge),
  'hostBridge comment: packaged smoke still required')
const unpackedPos = hostBridge.indexOf("'app.asar.unpacked'")
const appPathJoinPos = hostBridge.indexOf("join(appPath, 'node_modules'")
check(unpackedPos > -1, 'hostBridge probes app.asar.unpacked')
check(appPathJoinPos === -1 || unpackedPos < appPathJoinPos,
  'unpacked candidate ordered before join(appPath) probe (or asar-internal join omitted)')
check(/asarUnpack/.test(ebYml) && /@earendil-works/.test(ebYml),
  'electron-builder.yml asarUnpack includes @earendil-works')
const cliFn = hostBridge.match(/export function resolvePiCliPath[\s\S]*?\n\}/)
check(!!cliFn && /isAsarInternal/.test(cliFn[0]),
  'resolvePiCliPath rejects asar-internal require.resolve hits')
check(/for \(const base of module\.paths\)[\s\S]{0,200}isAsarInternal\(dir\)/.test(hostBridge),
  'findPiPackageDir skips asar-internal module.paths hits')
check(/aborting \|\| lastStopReason === 'aborted'/.test(session),
  'rpcSession agent_settled treats aborting as cancelled')
check(/editLastUser fork skipped runId=\$\{opts\.runId\}/.test(host), 'rpcHost editLastUser outer catch warns with opts.runId')

if (failed) {
  console.error(`\nsubagentRpc.selfcheck: ${failed} failed`)
  process.exit(1)
}
console.log('\nsubagentRpc.selfcheck: all passed')
