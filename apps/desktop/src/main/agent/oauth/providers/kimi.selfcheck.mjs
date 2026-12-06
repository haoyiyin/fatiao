/**
 * Selfcheck for kimiUsage + kimi adapter.
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/providers/kimi.selfcheck.mjs
 */

import assert from 'node:assert/strict'
import { parseKimiUsageResponse } from './kimiUsage.js'

let passed = 0
let failed = 0

function test(name, fn) {
  try {
    fn()
    passed++
  } catch (e) {
    console.error(`FAIL: ${name}`)
    console.error(e)
    failed++
  }
}

// === parseKimiUsageResponse ===
test('parseKimiUsageResponse: limits[] with TIME_UNIT_HOUR', () => {
  const payload = {
    limits: [
      {
        window: { duration: 5, timeUnit: 'TIME_UNIT_HOUR' },
        detail: { used: '10.5', limit: '100', remaining: '89.5', resetTime: '2026-12-07T00:00:00Z' },
      },
    ],
  }
  const snap = parseKimiUsageResponse(payload)
  assert.strictEqual(snap.status, 'ok')
  assert.strictEqual(snap.windows.length, 1)
  const w = snap.windows[0]
  assert.ok(w.used >= 10 && w.used <= 11)
  assert.strictEqual(w.limit, 100)
  assert.ok(w.resetsAt?.includes('2026-12-07'))
})

test('parseKimiUsageResponse: limits[] with TIME_UNIT_DAY', () => {
  const payload = {
    limits: [
      {
        window: { duration: 7, timeUnit: 'TIME_UNIT_DAY' },
        detail: { used: 50, limit: 500, remaining: 450, resetTime: 1733500000 },
      },
    ],
  }
  const snap = parseKimiUsageResponse(payload)
  assert.strictEqual(snap.windows[0].used, 50)
  assert.strictEqual(snap.windows[0].spanSeconds, 7 * 86400)
})

test('parseKimiUsageResponse: limits[] with TIME_UNIT_MONTH', () => {
  const payload = {
    limits: [
      {
        window: { duration: 1, timeUnit: 'TIME_UNIT_MONTH' },
        detail: { used: '200', limit: '1000', remaining: '800', resetTime: 1767225600000 },
      },
    ],
  }
  const snap = parseKimiUsageResponse(payload)
  assert.strictEqual(snap.windows[0].unit, 'MONTH')
  assert.ok(snap.windows[0].resetsAt?.includes('2026'))
})

test('parseKimiUsageResponse: derived used from limit - remaining', () => {
  const payload = {
    limits: [
      {
        window: { duration: 1, timeUnit: 'HOUR' },
        detail: { limit: 100, remaining: 75, resetTime: '2026-12-07T00:00:00Z' },
      },
    ],
  }
  const snap = parseKimiUsageResponse(payload)
  assert.strictEqual(snap.windows[0].used, 25)
})

test('parseKimiUsageResponse: boosterWallet note', () => {
  const payload = {
    limits: [
      {
        window: { duration: 1, timeUnit: 'DAY' },
        detail: { used: 10, limit: 100, remaining: 90, resetTime: '2026-12-07T00:00:00Z' },
        boosterWallet: 500,
      },
    ],
  }
  const snap = parseKimiUsageResponse(payload)
  assert.ok(snap.windows[0].note?.includes('Booster wallet'))
})

test('parseKimiUsageResponse: top-level usage fallback', () => {
  const payload = {
    usage: { used: 30, limit: 200, remaining: 170, resetTime: '2026-12-07T00:00:00Z' },
  }
  const snap = parseKimiUsageResponse(payload)
  assert.strictEqual(snap.windows.length, 1)
  assert.strictEqual(snap.windows[0].used, 30)
})

test('parseKimiUsageResponse: invalid payload -> error', () => {
  const snap = parseKimiUsageResponse(null)
  assert.strictEqual(snap.status, 'error')
})

test('parseKimiUsageResponse: empty limits -> error', () => {
  const snap = parseKimiUsageResponse({ limits: [] })
  assert.strictEqual(snap.status, 'error')
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
