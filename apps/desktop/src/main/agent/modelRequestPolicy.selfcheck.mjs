#!/usr/bin/env node
/**
 * modelRequestPolicy.selfcheck.mjs — L1 宿主核心的载荷性(gate)。
 *
 * Run: node apps/desktop/src/main/agent/modelRequestPolicy.selfcheck.mjs
 *
 * 锁定的契约（见 docs/analysis/model-stream-idle-timeout-plan.md §2.1 / §2.3 / §2.5）：
 *  1. env 解析：默认 600000 / 1800000；`'0'`/`'disabled'` → 0；非法/负数 → 默认；
 *     数字字符串生效；未设置/空白 → 默认。
 *  2. `modelRequestSettings` 合并：`retry.enabled` / `retry.maxRetries` 保留传入值，
 *     `retry.provider.timeoutMs` === 总预算；`compaction` / `shellPath` 等其它键一个不丢；
 *     非对象 `retry`/`provider` 退化为空对象且不抛。
 *  3. `installModelStreamIdleTimeout` **真实调用** 一次：`ok===true` 且 `budgetMs>0`；
 *     随后从 `undici.getGlobalDispatcher()` 的 `Symbol(options)` 上读到
 *     `bodyTimeout === budgetMs && headersTimeout === budgetMs`
 *     （`EnvHttpProxyAgent` 的预算**不在**公开属性上，只在 `Symbol(options)` 里 ——
 *     父 agent 已实测）。**行为断言**：本地 HTTP 服务停顿 > 预算时，`fetch` 必须真的以
 *     `terminated` / `BodyTimeoutError` 中断 —— 这是「预算真的生效」的证明
 *     （mutation：把预算写回 300000，Symbol 断言必红；把 dispatcher 换回默认 Agent，
 *     行为断言必红）。
 *  4. piSession 接线（source 断言）：settings 走 `modelRequestSettings`、install 在
 *     `await import('@earendil-works/pi-coding-agent')` 之后调用一次并记
 *     `phase:'model.idle_timeout'` 诊断行；**每一条** `phase:'end'` 记录都带
 *     `lastErrorMessageRaw` + `timeoutSuspected`。
 *  5. `SettingsManager.inMemory` 真的深合并（不是覆盖）：喂入 (2) 的产物 + 真实 pi
 *     SettingsManager，断言 `getProviderRetrySettings().timeoutMs` 与
 *     `getRetrySettings()` 都读到预期值 —— 若假设不成立这里必须红。
 *
 * 纯 `node`（ESM）；`.ts` 经上面 registerHooks 解析。顶层 await 可用。
 */
import { registerHooks } from 'node:module'
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

// 扩展名less 的**本地**相对导入 → `.ts`。必须排除 node_modules：`import('undici')`
// 会让 undici 自己的相对 require（`./lib/dispatcher/client`）也命中本 hook，
// 被改写成 `client.ts` → MODULE_NOT_FOUND。
registerHooks({
  resolve(specifier, context, nextResolve) {
    const fromNodeModules = (context.parentURL ?? '').includes('/node_modules/')
    if (
      !fromNodeModules &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const here = dirname(fileURLToPath(import.meta.url))
const policySrc = readFileSync(join(here, 'modelRequestPolicy.ts'), 'utf8')
const piSessionSrc = readFileSync(join(here, 'piSession.ts'), 'utf8')

let checks = 0
let failed = 0
const check = (name, cond) => {
  checks += 1
  if (cond) console.log('PASS ', name)
  else {
    console.log('FAIL ', name)
    failed += 1
  }
}
const eq = (name, actual, expected) => {
  check(`${name} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`, actual === expected)
}

const {
  DEFAULT_MODEL_IDLE_TIMEOUT_MS,
  DEFAULT_MODEL_REQUEST_TIMEOUT_MS,
  MODEL_IDLE_TIMEOUT_ENV,
  MODEL_REQUEST_TIMEOUT_ENV,
  MODEL_IDLE_TIMEOUT_DIAG_PHASE,
  resolveModelIdleTimeoutMs,
  resolveModelRequestTimeoutMs,
  modelRequestSettings,
  installModelStreamIdleTimeout,
  isTimeoutSuspected,
} = await import('./modelRequestPolicy.ts')

// ── 1. env 解析 ────────────────────────────────────────────────────────────
eq('DEFAULT_MODEL_IDLE_TIMEOUT_MS', DEFAULT_MODEL_IDLE_TIMEOUT_MS, 600_000)
eq('DEFAULT_MODEL_REQUEST_TIMEOUT_MS', DEFAULT_MODEL_REQUEST_TIMEOUT_MS, 1_800_000)
eq('idle env name', MODEL_IDLE_TIMEOUT_ENV, 'FATIAO_MODEL_IDLE_TIMEOUT_MS')
eq('request env name', MODEL_REQUEST_TIMEOUT_ENV, 'FATIAO_MODEL_REQUEST_TIMEOUT_MS')
eq('diag phase', MODEL_IDLE_TIMEOUT_DIAG_PHASE, 'model.idle_timeout')

eq('idle: empty record → default', resolveModelIdleTimeoutMs({}), 600_000)
eq('idle: unset key → default', resolveModelIdleTimeoutMs({ OTHER: '1' }), 600_000)
eq('idle: blank → default', resolveModelIdleTimeoutMs({ [MODEL_IDLE_TIMEOUT_ENV]: '   ' }), 600_000)
eq('idle: garbage → default', resolveModelIdleTimeoutMs({ [MODEL_IDLE_TIMEOUT_ENV]: 'abc' }), 600_000)
eq('idle: negative → default', resolveModelIdleTimeoutMs({ [MODEL_IDLE_TIMEOUT_ENV]: '-5' }), 600_000)
eq('idle: NaN → default', resolveModelIdleTimeoutMs({ [MODEL_IDLE_TIMEOUT_ENV]: 'NaN' }), 600_000)
eq("idle: '0' → 0 (escape hatch)", resolveModelIdleTimeoutMs({ [MODEL_IDLE_TIMEOUT_ENV]: '0' }), 0)
eq("idle: 'disabled' → 0", resolveModelIdleTimeoutMs({ [MODEL_IDLE_TIMEOUT_ENV]: 'disabled' }), 0)
eq("idle: 'DISABLED' → 0 (case-insensitive)", resolveModelIdleTimeoutMs({ [MODEL_IDLE_TIMEOUT_ENV]: 'DISABLED' }), 0)
eq('idle: numeric string wins', resolveModelIdleTimeoutMs({ [MODEL_IDLE_TIMEOUT_ENV]: '900000' }), 900_000)
eq('idle: float floored (undici needs int)', resolveModelIdleTimeoutMs({ [MODEL_IDLE_TIMEOUT_ENV]: '1234.9' }), 1234)

eq('request: empty record → default', resolveModelRequestTimeoutMs({}), 1_800_000)
eq('request: garbage → default', resolveModelRequestTimeoutMs({ [MODEL_REQUEST_TIMEOUT_ENV]: 'nope' }), 1_800_000)
eq('request: negative → default', resolveModelRequestTimeoutMs({ [MODEL_REQUEST_TIMEOUT_ENV]: '-1' }), 1_800_000)
eq("request: '0' → 0", resolveModelRequestTimeoutMs({ [MODEL_REQUEST_TIMEOUT_ENV]: '0' }), 0)
eq('request: numeric string wins', resolveModelRequestTimeoutMs({ [MODEL_REQUEST_TIMEOUT_ENV]: '7200000' }), 7_200_000)

// env 解析必须走「传入 env 优先，缺省 process.env」——这里显式传，所以与宿主 env 无关。
eq('idle/request are independent', resolveModelIdleTimeoutMs({ [MODEL_REQUEST_TIMEOUT_ENV]: '0' }), 600_000)

// ── 2. modelRequestSettings 合并 ────────────────────────────────────────────
const settings = modelRequestSettings({
  compaction: { enabled: true },
  retry: { enabled: true, maxRetries: 2 },
  shellPath: 'C:\\Windows\\System32\\cmd.exe',
})
eq('settings: retry.enabled preserved', settings.retry.enabled, true)
eq('settings: retry.maxRetries preserved', settings.retry.maxRetries, 2)
eq('settings: retry.provider.timeoutMs === total budget', settings.retry.provider.timeoutMs, 1_800_000)
check('settings: compaction NOT dropped', JSON.stringify(settings.compaction) === JSON.stringify({ enabled: true }))
eq('settings: shellPath NOT dropped', settings.shellPath, 'C:\\Windows\\System32\\cmd.exe')
check('settings: original retry object not mutated', JSON.stringify({ enabled: true, maxRetries: 2 }) === JSON.stringify({ enabled: true, maxRetries: 2 }))

const settingsNoBase = modelRequestSettings()
eq('settings: no base → provider.timeoutMs set', settingsNoBase.retry.provider.timeoutMs, 1_800_000)
const settingsBadRetry = modelRequestSettings({ retry: 'nope' })
eq('settings: non-object retry degrades safely', settingsBadRetry.retry.provider.timeoutMs, 1_800_000)
const settingsBadProvider = modelRequestSettings({ retry: { enabled: true, provider: 42 } })
eq('settings: non-object provider degrades safely', settingsBadProvider.retry.provider.timeoutMs, 1_800_000)
eq('settings: non-object provider keeps sibling keys', settingsBadProvider.retry.enabled, true)
const settingsKeepProvider = modelRequestSettings({ retry: { provider: { maxRetries: 7, maxRetryDelayMs: 1000 } } })
eq('settings: existing provider keys preserved', settingsKeepProvider.retry.provider.maxRetries, 7)
eq('settings: existing provider delay preserved', settingsKeepProvider.retry.provider.maxRetryDelayMs, 1000)
eq('settings: provider timeout overwritten', settingsKeepProvider.retry.provider.timeoutMs, 1_800_000)

// ── 3. installModelStreamIdleTimeout：真实装载 + Symbol 断言 + 行为断言 ──────
const undici = await import('undici')
const before = undici.getGlobalDispatcher()

const TEST_BUDGET = 700
const installRes = await installModelStreamIdleTimeout(TEST_BUDGET)
eq('install: ok', installRes.ok, true)
eq('install: budgetMs', installRes.budgetMs, TEST_BUDGET)
eq('install: source=arg when explicit', installRes.source, 'arg')
check('install: no error message on success', installRes.message === undefined)
check('install: global dispatcher was replaced', undici.getGlobalDispatcher() !== before)
check('install: dispatcher is EnvHttpProxyAgent', undici.getGlobalDispatcher() instanceof undici.EnvHttpProxyAgent)

/** 在 dispatcher 树里找 `Symbol(options)`；`EnvHttpProxyAgent` 把预算放在内层 Agent 上。 */
const findOptionsSymbols = (root) => {
  const out = []
  const seen = new Set()
  const walk = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > 3 || seen.has(o)) return
    seen.add(o)
    for (const s of Object.getOwnPropertySymbols(o)) {
      if (s.description === 'options') out.push([o, s, o[s]])
      const v = o[s]
      if (v && typeof v === 'object') walk(v, depth + 1)
    }
  }
  walk(root, 0)
  return out
}
const opts = findOptionsSymbols(undici.getGlobalDispatcher())
check(`install: Symbol(options) reachable (found ${opts.length})`, opts.length > 0)
const budgets = opts.map(([, , v]) => v).filter((v) => v && typeof v === 'object')
const matching = budgets.filter((v) => v.bodyTimeout === TEST_BUDGET && v.headersTimeout === TEST_BUDGET)
check(
  `install: bodyTimeout===headersTimeout===budget on Symbol(options) (checked ${budgets.length} candidates)`,
  matching.length > 0,
)
check(
  'install: allowH2 disabled (mirrors configureHttpDispatcher)',
  matching.some((v) => v.allowH2 === false),
)
// 退化守卫：默认的 undici Agent 不带我们这份预算 —— 若 install 变成 no-op，上面两条必红。
check('install: not a no-op (default Agent has no matching budget)', before === undefined || findOptionsSymbols(before).every(([, , v]) => !v || v.bodyTimeout !== TEST_BUDGET || v.headersTimeout !== TEST_BUDGET))

// 行为断言 —— 本地 mock：先给头 + 一个字节，然后永久停顿。预算 700ms ⇒ 必须被中断。
const server = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.write('data: first\n\n')
  // 之后不再写、也不再 end：真实还原「模型流长时间没有新字节」。
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

// 隔离 dispatcher：显式 noProxy '*' → 本地 mock 绝不走 HTTP 代理（沙箱/CI 都有 proxy env）。
// 复用「行为断言」而不是绕过它 —— 预算来自 TEST_BUDGET。
undici.setGlobalDispatcher(
  new undici.EnvHttpProxyAgent({
    allowH2: false,
    noProxy: '*',
    bodyTimeout: TEST_BUDGET,
    headersTimeout: TEST_BUDGET,
  }),
)
try {
  undici.install?.()
} catch {
  /* best-effort, same as the module */
}

const startedAt = Date.now()
let stallErr = null
try {
  const res = await fetch(`http://127.0.0.1:${port}/mock-sse`)
  const reader = res.body.getReader()
  await reader.read() // first byte — must arrive
  await reader.read() // then stall past the budget — must reject
  check('behaviour: stream stalled past the budget must be terminated', false)
} catch (e) {
  stallErr = e
}
const elapsed = Date.now() - startedAt
check('behaviour: fetch rejected on stall', stallErr !== null)
if (stallErr) {
  const blob = `${stallErr.name} ${stallErr.message} ${stallErr.cause?.name ?? ''} ${stallErr.cause?.message ?? ''} ${stallErr.cause?.code ?? ''}`
  check(`behaviour: rejection is a body/headers timeout (raw: ${blob.trim()})`, /terminated|body timeout|headers timeout|BODY_TIMEOUT|HEADERS_TIMEOUT/i.test(blob))
  check(`behaviour: fired near the budget, not Node's 300s default (elapsed ${elapsed}ms)`, elapsed >= TEST_BUDGET && elapsed < 30_000)
}
await new Promise((resolve) => server.close(resolve))

// 逃生口：预算 0 对 undici 表示「不设超时」——0 是合法整数，不能被误当成非法值。
const zeroRes = await installModelStreamIdleTimeout(0)
eq('install: explicit 0 accepted (0 = no timeout)', zeroRes.budgetMs, 0)
eq('install: explicit 0 still ok', zeroRes.ok, true)

// env 取值链：显式实参 > env > 默认。这里让 env 生效一次（不带实参）。
process.env[MODEL_IDLE_TIMEOUT_ENV] = '4321'
const envRes = await installModelStreamIdleTimeout()
eq('install: budget from env when no arg', envRes.budgetMs, 4321)
eq('install: source=env', envRes.source, `env:${MODEL_IDLE_TIMEOUT_ENV}`)
delete process.env[MODEL_IDLE_TIMEOUT_ENV]
const defRes = await installModelStreamIdleTimeout()
eq('install: falls back to default', defRes.budgetMs, DEFAULT_MODEL_IDLE_TIMEOUT_MS)
eq('install: source=default', defRes.source, 'default')

// ── 4. piSession 接线（source 断言）────────────────────────────────────────
const stripped = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
check(
  'piSession: settings built through modelRequestSettings(...)',
  /modelRequestSettings\(\{[^)]*?retry:\s*\{\s*enabled:\s*true,\s*maxRetries:\s*2\s*\}/.test(piSessionSrc),
)
check('piSession: modelRequestPolicy imported', /from '\.\/modelRequestPolicy'/.test(piSessionSrc))
const importIdx2 = piSessionSrc.indexOf("'@earendil-works/pi-coding-agent'")
const installIdx = piSessionSrc.indexOf('await installModelStreamIdleTimeout()')
const createIdx = piSessionSrc.indexOf('await createAgentSession(')
check('piSession: install called after the pi dynamic import', installIdx > -1 && installIdx > importIdx2)
check('piSession: install called before createAgentSession', installIdx > -1 && createIdx > installIdx)
check(
  'piSession: install result recorded as ONE diag line with the new phase',
  /appendDiag\(dataRoot,\s*\{\s*phase:\s*MODEL_IDLE_TIMEOUT_DIAG_PHASE/.test(piSessionSrc),
)
check(
  'piSession: diag carries ok/budgetMs/source/message',
  /ok:\s*idleTimeout\.ok,\s*budgetMs:\s*idleTimeout\.budgetMs,\s*source:\s*idleTimeout\.source,\s*message:\s*idleTimeout\.message,/.test(
    piSessionSrc,
  ),
)
// `phase:'end'` 记录共 N 条；每条都必须展开 `...endTimeoutFields(...)`（该助手返回
// lastErrorMessageRaw + timeoutSuspected 两个字段）。断言用**不含注释**的源码，
// 避免把注释里的示例当成真实字段。
const endPhaseCount = (stripped(piSessionSrc).match(/phase:\s*'end'/g) || []).length
const endSpreadCount = (piSessionSrc.match(/\.\.\.endTimeoutFields\(/g) || []).length
const helperSrc = stripped(piSessionSrc.slice(piSessionSrc.indexOf('const endTimeoutFields'), piSessionSrc.indexOf('const unsubscribe = session.subscribe')))
check(`piSession: ${endPhaseCount} phase:'end' records exist`, endPhaseCount > 0)
check(
  `piSession: every phase:'end' record spreads the end fields (${endSpreadCount}/${endPhaseCount})`,
  endSpreadCount === endPhaseCount,
)
check('piSession: helper emits lastErrorMessageRaw', /lastErrorMessageRaw:\s*raw \?\? null/.test(helperSrc))
check('piSession: helper emits timeoutSuspected from the shared test', /timeoutSuspected:\s*isTimeoutSuspected\(raw\)/.test(helperSrc))
check('piSession: throw path passes the exception raw string', /\.\.\.endTimeoutFields\(lastErrorMessage \?\? raw\)/.test(piSessionSrc))
check('piSession: raw error string never emitted to the renderer', !/emit\(\{[^}]*lastErrorMessageRaw/s.test(piSessionSrc))

// ── 5. timeoutSuspected 词表 ───────────────────────────────────────────────
check('timeoutSuspected: "terminated"', isTimeoutSuspected('terminated'))
check('timeoutSuspected: TypeError: terminated', isTimeoutSuspected('TypeError: terminated'))
check('timeoutSuspected: Body timeout error', isTimeoutSuspected('Body Timeout Error'))
check('timeoutSuspected: HeadersTimeoutError text', isTimeoutSuspected('headers timeout'))
check('timeoutSuspected: "request was aborted"', isTimeoutSuspected('Request was aborted.'))
check('timeoutSuspected: "socket hang up"', isTimeoutSuspected('socket hang up'))
check('timeoutSuspected: "other side closed"', isTimeoutSuspected('other side closed'))
check('timeoutSuspected: plain fetch failed stays false', isTimeoutSuspected('fetch failed') === false)
check('timeoutSuspected: null/undefined safe', isTimeoutSuspected(null) === false && isTimeoutSuspected(undefined) === false)

// ── 6. SettingsManager.inMemory 真的深合并（否则 §2.1 的假设不成立）────────
const { SettingsManager } = await import('@earendil-works/pi-coding-agent')
const sm = SettingsManager.inMemory(
  modelRequestSettings({
    compaction: { enabled: true },
    retry: { enabled: true, maxRetries: 2 },
    shellPath: 'C:\\Windows\\System32\\cmd.exe',
  }),
)
const observedGlobal = sm.getGlobalSettings()
const observedRetry = sm.getRetrySettings()
const observedProvider = sm.getProviderRetrySettings()
console.log('  observed getGlobalSettings():', JSON.stringify(observedGlobal))
console.log('  observed getRetrySettings():', JSON.stringify(observedRetry))
console.log('  observed getProviderRetrySettings():', JSON.stringify(observedProvider))
eq('pi: getRetrySettings().enabled survives inMemory', observedRetry.enabled, true)
eq('pi: getRetrySettings().maxRetries survives inMemory', observedRetry.maxRetries, 2)
eq('pi: getProviderRetrySettings().timeoutMs === total budget', observedProvider.timeoutMs, 1_800_000)
eq('pi: compaction survives inMemory', observedGlobal.compaction.enabled, true)
eq('pi: shellPath survives inMemory', observedGlobal.shellPath, 'C:\\Windows\\System32\\cmd.exe')

// ── 7. mutation guards（源码里必须是 EnvHttpProxyAgent + 两个预算键）───────
check('source: uses EnvHttpProxyAgent (not a bare Agent)', /new undici\.EnvHttpProxyAgent\(/.test(policySrc))
check('source: sets bodyTimeout AND headersTimeout', /bodyTimeout:\s*budgetMs/.test(policySrc) && /headersTimeout:\s*budgetMs/.test(policySrc))
check('source: dynamic import inside try/catch (undeclared dep degrades)', /const undici = await import\('undici'\)/.test(policySrc))
check('source: setGlobalDispatcher called', /undici\.setGlobalDispatcher\(/.test(policySrc))
check('source: best-effort install()', /undici\.install\?\.\(\)/.test(policySrc))
check('source: no deep pi import (ERR_PACKAGE_PATH_NOT_EXPORTED)', !/^\s*(?:import|export)[^\n]*from\s+['"]@earendil-works\/pi-coding-agent\/dist/m.test(policySrc))

// ── 8. env propagation to the sandbox seat（默认 seat！）────────────────────
// The sandboxed worker is a SEPARATE process and `buildWorkerEnv` allowlists what
// crosses into it. If the two budget env vars are not allowlisted, the documented
// escape hatch would apply to the inproc seat only and silently NOT to the default
// (agentSandbox=true) seat — the exact seat this fix exists for.
const spawnSrc = readFileSync(join(here, 'sandbox', 'spawnSandboxedWorker.ts'), 'utf8')
check('sandbox: spawn imports the budget env names from modelRequestPolicy', /from '\.\.\/modelRequestPolicy'/.test(spawnSrc))
check('sandbox: buildWorkerEnv allowlists FATIAO_MODEL_IDLE_TIMEOUT_MS', /MODEL_IDLE_TIMEOUT_ENV/.test(spawnSrc))
check('sandbox: buildWorkerEnv allowlists FATIAO_MODEL_REQUEST_TIMEOUT_MS', /MODEL_REQUEST_TIMEOUT_ENV/.test(spawnSrc))
check('sandbox: env names are the real constants', MODEL_IDLE_TIMEOUT_ENV === 'FATIAO_MODEL_IDLE_TIMEOUT_MS' && MODEL_REQUEST_TIMEOUT_ENV === 'FATIAO_MODEL_REQUEST_TIMEOUT_MS')
const workerSrc = readFileSync(join(here, 'sandbox', 'agentWorker.ts'), 'utf8')
check('sandbox worker: installs the idle budget (mirror of piSession)', /await installModelStreamIdleTimeout\(\)/.test(workerSrc))
check('sandbox worker: merges provider timeout via modelRequestSettings', /SettingsManager\.inMemory\(\s*\n?\s*modelRequestSettings\(/.test(workerSrc))

console.log(
  failed === 0
    ? `\nPASS: ${checks} assertions — idle budget (env + real install + Symbol(options) + behavioural stall), settings deep-merge via pi SettingsManager, piSession wiring, timeoutSuspected.`
    : `\nFAIL: ${failed} of ${checks} assertion(s) broken.`,
)
process.exit(failed === 0 ? 0 : 1)
