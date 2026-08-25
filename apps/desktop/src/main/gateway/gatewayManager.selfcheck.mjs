#!/usr/bin/env node
/**
 * gatewayManager selfcheck — run:
 *   node apps/desktop/src/main/gateway/gatewayManager.selfcheck.mjs
 *
 * Static + pure-function focus (no live gateway spawn). Imports the REAL
 * gatewayManager.ts via Node typeless ESM. gatewayManager.ts value-imports
 * `electron`; stubbed here with a no-op EventEmitter `app` because only the
 * module top-level + pure/exported helpers are under test (init wires
 * app.on('will-quit') at import time; nothing else touches electron here).
 */
import { registerHooks } from 'node:module'
import { EventEmitter } from 'node:events'
import { execSync } from 'node:child_process'

const STUBS = {
  electron: `import { EventEmitter } from 'node:events';
const app = new EventEmitter();
export { app };`,
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.prototype.hasOwnProperty.call(STUBS, specifier)) {
      return { url: 'virtual://stub/' + encodeURIComponent(specifier), shortCircuit: true }
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.startsWith('virtual://stub/')) {
      const key = decodeURIComponent(url.slice('virtual://stub/'.length))
      return { format: 'module', source: STUBS[key], shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})

const {
  status,
  resolveNodeRuntime,
  nodeVersionSatisfies,
  getRecentLogs,
  probeReady,
  generateGatewayToken,
  upsertChannelConfig,
  removeChannelConfig,
} = await import('./gatewayManager.ts')

let failed = 0

function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

async function run_() {
  // ── Case 1: resolveNodeRuntime with no env override ──
  let realNodeV = 'unknown'
  try {
    realNodeV = execSync('node -v', { windowsHide: true }).toString().trim()
  } catch {
    // node not discoverable
  }
  console.log('INFO: real node -v =', realNodeV)

  const savedEnv = process.env.FATIAO_GATEWAY_NODE
  delete process.env.FATIAO_GATEWAY_NODE
  const rt = resolveNodeRuntime()
  if (savedEnv !== undefined) process.env.FATIAO_GATEWAY_NODE = savedEnv
  check(rt !== null, 'resolveNodeRuntime() returns non-null on this box')
  check(rt === 'node', "resolveNodeRuntime() === 'node'")

  // ── Case 2: nodeVersionSatisfies pure helper ──
  check(nodeVersionSatisfies('22.22.2') === false, '22.22.2 → false (below floor)')
  check(nodeVersionSatisfies('22.22.3') === true, '22.22.3 → true (floor)')
  check(nodeVersionSatisfies('24.15.0') === true, '24.15.0 → true')
  check(nodeVersionSatisfies('24.14.9') === false, '24.14.9 → false')
  check(nodeVersionSatisfies('25.9.0') === true, '25.9.0 → true')
  check(nodeVersionSatisfies('25.8.0') === false, '25.8.0 → false')
  check(nodeVersionSatisfies('26.0.0') === true, '26.0.0 → true')
  check(nodeVersionSatisfies('garbage') === false, 'garbage → false')

  // ── Case 3: getRecentLogs cap + edge cases ──
  let capOk = true
  let noThrow = true
  try {
    const big = getRecentLogs(5000)
    if (!(Array.isArray(big) && big.length <= 1000)) capOk = false
    const zero = getRecentLogs(0)
    if (!(Array.isArray(zero) && zero.length === 0)) capOk = false
    const neg = getRecentLogs(-5)
    if (!(Array.isArray(neg) && neg.length === 0)) capOk = false
  } catch {
    noThrow = false
  }
  check(capOk, 'getRecentLogs(5000) length ≤ 1000; 0/negative → []')
  check(noThrow, 'getRecentLogs edge cases throw nothing')

  // ── Case 4: status() initial shape ──
  const s0 = status()
  check(s0.state === 'idle', "status().state === 'idle'")
  check(s0.running === false, "status().running === false")
  check(s0.pid === null, 'status().pid === null')
  check(s0.port === 18789, 'status().port === 18789')
  check(s0.message === undefined, 'status().message === undefined (initial)')

  // ── Case 5: probeReady on closed port → false, no throw ──
  let probeOk = true
  let probeVal = false
  try {
    probeVal = await probeReady(9, 100)
  } catch {
    probeOk = false
  }
  check(probeOk, 'probeReady(9, 100) throws nothing')
  check(probeVal === false, 'probeReady(9, 100) → false (closed port)')

  // ── Case 6: generateGatewayToken pure helper ──
  const tok = generateGatewayToken()
  check(
    typeof tok === 'string' && tok.length === 64 && /^[0-9a-f]+$/.test(tok),
    'generateGatewayToken → 64-char lowercase hex'
  )

  // ── Case 7: upsertChannelConfig / removeChannelConfig round-trip ──
  const u1 = upsertChannelConfig('', 'qqbot', { appId: 'A', clientSecret: 'S' })
  let p1
  try { p1 = JSON.parse(u1) } catch { p1 = null }
  check(p1 && p1.channels.qqbot.enabled === true, 'upsert: channels.qqbot.enabled === true')
  check(p1 && p1.channels.qqbot.appId === 'A', 'upsert: sets appId')
  const u2 = upsertChannelConfig(u1, 'qqbot', { appId: 'B' })
  let p2
  try { p2 = JSON.parse(u2) } catch { p2 = null }
  check(
    p2 && p2.channels.qqbot.appId === 'B' && p2.channels.qqbot.enabled === true,
    'upsert: replaces section with {enabled:true,...values} (plan shape)'
  )
  // Re-upsert with both fields restores full section.
  const u3 = upsertChannelConfig(u2, 'qqbot', { appId: 'C', clientSecret: 'T' })
  let p3
  try { p3 = JSON.parse(u3) } catch { p3 = null }
  check(
    p3 && p3.channels.qqbot.appId === 'C' && p3.channels.qqbot.clientSecret === 'T',
    'upsert: full section rebuilt when both fields provided'
  )
  const r1 = removeChannelConfig(u2, 'qqbot')
  let pr
  try { pr = JSON.parse(r1) } catch { pr = null }
  check(pr && !('qqbot' in (pr.channels || {})), 'removeChannelConfig: deletes channel section')
  const bad = upsertChannelConfig('not json {', 'qqbot', { appId: 'x' })
  let pb
  try { pb = JSON.parse(bad) } catch { pb = null }
  check(pb && pb.channels.qqbot.appId === 'x', 'upsert tolerant of bad existing JSON')

  console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
  if (failed > 0) process.exit(1)
}

run_().catch((err) => {
  console.error(err)
  process.exit(1)
})
