#!/usr/bin/env node
// decisionsPack.e2e.mjs — end-to-end check of the decisions pack *as the app loads it*:
// register() → status → offline install from the bundled runtime/wheels/model →
// decide with a preset and with authored questions.
//
// Pure Node (no Electron): backend.js only talks to node builtins + pythonenv.mjs,
// so this exercises the real code path, including the pip --target install.
//
// Usage:
//   node apps/desktop/scripts/decisionsPack.e2e.mjs                 # uses the app data root
//   FATIAO_DECISIONS_PACK=<dir> node ...                            # test another copy
//   LAYA_E2E_FRESH=1 node ...                                  # wipe pylibs first (re-install)

import { existsSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..', '..', '..')

function dataRoot() {
  if (process.env.FATIAO_DATA_ROOT) return process.env.FATIAO_DATA_ROOT
  if (process.platform === 'win32') return join(process.env.APPDATA || homedir(), 'Fatiao')
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'Fatiao')
  return join(homedir(), '.config', 'Fatiao')
}

const DR = dataRoot()
process.env.FATIAO_DATA_ROOT = DR
const PACK = process.env.FATIAO_DECISIONS_PACK || join(DR, 'agent', 'plugins', 'decisions')

let passed = 0
const failures = []
function check(name, ok, detail = '') {
  if (ok) {
    passed++
    console.log(`  ok   ${name}${detail ? ` — ${detail}` : ''}`)
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`)
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

async function main() {
  console.log(`pack: ${PACK}`)
  console.log(`dataRoot: ${DR}`)
  if (!existsSync(join(PACK, 'backend.js'))) throw new Error(`no pack at ${PACK} — run stage-decisions-workshop.mjs first`)
  if (process.env.LAYA_E2E_FRESH === '1') {
    rmSync(join(PACK, 'pylibs'), { recursive: true, force: true })
    console.log('wiped pylibs (fresh install path)')
  }

  const tools = new Map()
  const lifecycle = []
  const bridge = {
    registerTool: (name, fn) => tools.set(name, fn),
    registerIpcChannel: () => {},
    registerService: () => {},
    registerRetrieval: () => {},
    require: async () => {
      throw new Error('pack must not require host modules')
    },
    host: { call: async () => ({}) },
    onLifecycle: (fn) => lifecycle.push(fn),
  }

  const mod = await import(new URL(`file://${join(PACK, 'backend.js')}`).href)
  const dispose = await mod.register(bridge)
  check('register() exposes decide + status', tools.has('decide') && tools.has('status'), [...tools.keys()].join(','))
  check('register() subscribes to lifecycle', lifecycle.length === 1)

  // 1) cold state
  let st = await tools.get('status')({ action: 'state' })
  console.log(`  state: runtime=${st.runtime} model=${st.model} bundled=${st.bundled} status=${st.status}`)
  check('model ships with the pack', st.model === true)
  check('engine reported as local', st.engine === 'local', `engine=${st.engine} localReady=${st.localReady}`)
  check('presets listed', Array.isArray(st.presets) && st.presets.includes('triage'), (st.presets || []).join(','))

  // 2) install (offline from bundled assets); the tool call itself must be
  //    non-throwing while it runs, per the pack contract.
  if (!st.runtime) {
    const t0 = Date.now()
    const kicked = await tools.get('status')({ action: 'install' })
    check('install starts without throwing', kicked.status !== 'error', JSON.stringify(kicked).slice(0, 120))
    for (let i = 0; i < 120; i++) {
      await new Promise((r) => setTimeout(r, 2000))
      st = await tools.get('status')({ action: 'state' })
      if (st.runtime && st.model) break
      if (st.phase === 'error') break
    }
    check('offline install completes', st.runtime === true, `${((Date.now() - t0) / 1000).toFixed(0)}s, phase=${st.phase}, error=${st.error || '-'}`)
  } else {
    console.log('  (runtime already installed)')
  }

  // 3) decide via preset (Chinese, the primary fatiao locale)
  const zhThreat = '您好，三月份被扣了两次款。请在今天之内退还多扣的钱，否则我们将取消订阅。'
  const zhCalm = '谢谢，问题已经解决了，用起来很顺手。'
  const t1 = Date.now()
  const r1 = await tools.get('decide')({ state: zhThreat, preset: 'triage', lang: 'zh' })
  const ms1 = Date.now() - t1
  check('preset triage returns answers', !!r1.answers && Object.keys(r1.answers).length === 4, `preset=${r1.preset} wall=${ms1}ms infer=${r1.usage?.latency_ms}ms`)
  check('triage routes billing correctly', r1.answers?.intent?.choice === 'billing', `intent=${r1.answers?.intent?.choice}`)
  check('triage flags the refund request', (r1.answers?.refund?.noul ?? 0) > 0.5, `refund=${r1.answers?.refund?.noul}`)
  check('triage flags churn risk', (r1.answers?.churn?.noul ?? 0) > 0.5, `churn=${r1.answers?.churn?.noul}`)
  check('urgency scores above the lowest level', (r1.answers?.urgency?.score ?? 0) > 0.5, `urgency=${r1.answers?.urgency?.score}`)

  const r2 = await tools.get('decide')({ state: zhCalm, preset: 'triage', lang: 'zh' })
  check('calm message scores low churn', (r2.answers?.churn?.noul ?? 1) < 0.5, `churn=${r2.answers?.churn?.noul}`)

  // 4) decide via authored questions + a gate
  const r3 = await tools.get('decide')({
    state: zhThreat,
    'questions-json': JSON.stringify({
      topic: { type: 'choice', instructions: '`state` 属于哪个主题？', criteria: { billing: '账单、付款、退款', technical: '故障、报错' } },
      escalate: { type: 'noul', instructions: '这条消息是否需要人工优先处理？' },
    }),
    gate: 0.99,
  })
  check('authored questions answered', !!r3.answers?.topic || !!r3.review?.topic, Object.keys({ ...r3.answers, ...r3.review }).join(','))
  check('gate routing works', r3.gate === 0.99, `answers=${Object.keys(r3.answers || {}).length} review=${Object.keys(r3.review || {}).length}`)

  // 5) bad input is reported, not thrown
  const bad = await tools.get('decide')({ state: 'x', 'questions-json': '{not json' })
  check('malformed questions-json -> error field', bad.status === 'error', String(bad.message).slice(0, 60))
  const bad2 = await tools.get('decide')({ state: 'x', preset: 'nope' })
  check('unknown preset -> error field', bad2.status === 'error', String(bad2.message).slice(0, 60))

  // 6) latency budget (the model is warm by now)
  const t2 = Date.now()
  await tools.get('decide')({ state: zhThreat, preset: 'email', lang: 'zh' })
  const ms2 = Date.now() - t2
  check('warm preset call under 3s', ms2 < 3000, `${ms2}ms`)

  dispose?.()
  console.log(`\ndecisionsPack e2e: ${passed} passed, ${failures.length} failed`)
  for (const f of failures) console.log(`  - ${f}`)
  process.exit(failures.length ? 1 : 0)
}

main().catch((e) => {
  console.error(`decisionsPack e2e crashed: ${e.stack || e}`)
  process.exit(1)
})
