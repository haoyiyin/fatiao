// Self-check: npx tsx apps/desktop/src/main/workflow/scheduleDue.selfcheck.ts
// Fixed-clock tests for scheduleDue helpers.
import {
  MIN_INTERVAL_MS,
  isAutomationDue,
  parseHHmm,
  resolveOnceFireAtMs,
  zonedParts,
  sameCalendarDay,
} from './scheduleDue'
import type { AutomationSchedule } from './automationsStore'

let passed = 0
let failed = 0

function assert(cond: boolean, label: string) {
  if (cond) {
    passed++
  } else {
    failed++
    console.error(`FAIL: ${label}`)
  }
}

// ── parseHHmm ──
{
  assert(parseHHmm('08:30')?.h === 8, 'parseHHmm 08:30 h=8')
  assert(parseHHmm('08:30')?.m === 30, 'parseHHmm 08:30 m=30')
  assert(parseHHmm('00:00')?.h === 0, 'parseHHmm 00:00 h=0')
  assert(parseHHmm('23:59')?.h === 23, 'parseHHmm 23:59 h=23')
  assert(parseHHmm('24:00') === null, 'parseHHmm 24:00 → null')
  assert(parseHHmm('8:30') === null, 'parseHHmm 8:30 → null (no leading zero)')
  assert(parseHHmm('') === null, 'parseHHmm empty → null')
  assert(parseHHmm('abc') === null, 'parseHHmm abc → null')
}

// ── interval: null lastRunAt → false ──
{
  const sched: AutomationSchedule = { kind: 'interval', intervalMs: 60_000 }
  const now = 1_000_000
  assert(!isAutomationDue(sched, now, null), 'interval null last → false')
  assert(!isAutomationDue(sched, now, undefined), 'interval undefined last → false')
}

// ── interval: due when elapsed ──
{
  const sched: AutomationSchedule = { kind: 'interval', intervalMs: 60_000 }
  const lastRun = 1_000_000
  // exactly at interval
  assert(isAutomationDue(sched, lastRun + 60_000, lastRun), 'interval due at exactly intervalMs')
  // over
  assert(isAutomationDue(sched, lastRun + 120_000, lastRun), 'interval due over intervalMs')
}

// ── interval: clamped to MIN_INTERVAL_MS ──
{
  const sched: AutomationSchedule = { kind: 'interval', intervalMs: 5_000 }
  const lastRun = 1_000_000
  assert(!isAutomationDue(sched, lastRun + 25_000, lastRun), 'interval 5s interval not due at 25s')
  assert(isAutomationDue(sched, lastRun + MIN_INTERVAL_MS, lastRun), 'interval 5s interval due at 30s (MIN)')
}

// ── interval: not yet elapsed ──
{
  const sched: AutomationSchedule = { kind: 'interval', intervalMs: 60_000 }
  const lastRun = 1_000_000
  assert(!isAutomationDue(sched, lastRun + 30_000, lastRun), 'interval not due at 30s of 60s')
}

// ── daily: same day lastRun → false ──
{
  const sched: AutomationSchedule = { kind: 'daily', dailyAt: '09:00' }
  // Use fixed "wall clock": 2025-06-15T10:00:00 local
  const now = new Date(2025, 5, 15, 10, 0, 0).getTime()
  // lastRun = same day 09:01
  const lastRun = new Date(2025, 5, 15, 9, 1, 0).getTime()
  assert(!isAutomationDue(sched, now, lastRun), 'daily same day lastRun → false')
}

// ── daily: null lastRun, past target minute → true (enable seed same-day blocks, but null is different) ──
{
  const sched: AutomationSchedule = { kind: 'daily', dailyAt: '09:00' }
  const now = new Date(2025, 5, 15, 10, 0, 0).getTime()
  assert(isAutomationDue(sched, now, null), 'daily null last past target → true')
}

// ── daily: before target minute → false ──
{
  const sched: AutomationSchedule = { kind: 'daily', dailyAt: '09:00' }
  const now = new Date(2025, 5, 15, 8, 30, 0).getTime()
  assert(!isAutomationDue(sched, now, null), 'daily before target → false')
}

// ── daily: different day lastRun → true ──
{
  const sched: AutomationSchedule = { kind: 'daily', dailyAt: '09:00' }
  const now = new Date(2025, 5, 16, 10, 0, 0).getTime()
  const lastRun = new Date(2025, 5, 15, 10, 0, 0).getTime()
  assert(isAutomationDue(sched, now, lastRun), 'daily different day lastRun → true')
}

// ── once: future → false ──
{
  const future = new Date()
  future.setFullYear(future.getFullYear() + 1)
  const at = future.toISOString()
  const sched: AutomationSchedule = { kind: 'once', at }
  const now = Date.now()
  assert(!isAutomationDue(sched, now, null), 'once future → false')
}

// ── once: past + null last → true ──
{
  const past = new Date(Date.now() - 3600_000) // 1 hour ago
  const at = past.toISOString()
  const sched: AutomationSchedule = { kind: 'once', at }
  const now = Date.now()
  assert(isAutomationDue(sched, now, null), 'once past + null last → true')
}

// ── once: past + non-null last → false (already claimed) ──
{
  const past = new Date(Date.now() - 7200_000)
  const at = past.toISOString()
  const sched: AutomationSchedule = { kind: 'once', at }
  const now = Date.now()
  assert(!isAutomationDue(sched, now, 1), 'once past + non-null last → false')
}

// ── weekly: wrong day → false ──
{
  // 2025-06-15 is a Sunday (dow=0). days=[1,2,3] is Mon-Wed.
  const sched: AutomationSchedule = { kind: 'weekly', days: [1, 2, 3], at: '09:00' }
  const now = new Date(2025, 5, 15, 10, 0, 0).getTime() // Sunday
  assert(!isAutomationDue(sched, now, null), 'weekly wrong day (Sun not in Mon-Wed) → false')
}

// ── weekly: correct day, past target, null last → true ──
{
  // 2025-06-16 is a Monday (dow=1)
  const sched: AutomationSchedule = { kind: 'weekly', days: [1], at: '09:00' }
  const now = new Date(2025, 5, 16, 10, 0, 0).getTime() // Monday 10:00
  assert(isAutomationDue(sched, now, null), 'weekly correct day past target null last → true')
}

// ── weekly: correct day, before target → false ──
{
  const sched: AutomationSchedule = { kind: 'weekly', days: [1], at: '09:00' }
  const now = new Date(2025, 5, 16, 8, 0, 0).getTime() // Monday 08:00
  assert(!isAutomationDue(sched, now, null), 'weekly correct day before target → false')
}

// ── weekly: same day lastRun → false ──
{
  const sched: AutomationSchedule = { kind: 'weekly', days: [1], at: '09:00' }
  const now = new Date(2025, 5, 16, 10, 0, 0).getTime() // Monday 10:00
  const lastRun = new Date(2025, 5, 16, 9, 1, 0).getTime() // Monday 09:01
  assert(!isAutomationDue(sched, now, lastRun), 'weekly same day lastRun → false')
}

// ── resolveOnceFireAtMs: ISO instant ──
{
  const ms = resolveOnceFireAtMs('2025-06-15T10:00:00Z', undefined, 0)
  assert(ms === Date.UTC(2025, 5, 15, 10, 0, 0), 'resolveOnce ISO instant Z')
}

// ── resolveOnceFireAtMs: ISO with +08:00 offset ──
{
  const ms = resolveOnceFireAtMs('2025-06-15T10:00:00+08:00', undefined, 0)
  // 10:00 +08:00 = 02:00 UTC
  assert(ms === Date.UTC(2025, 5, 15, 2, 0, 0), 'resolveOnce ISO +08:00 offset')
}

// ── resolveOnceFireAtMs: wall clock local ──
{
  const ms = resolveOnceFireAtMs('2025-06-15T10:00', undefined, 0)
  const local = new Date(2025, 5, 15, 10, 0, 0).getTime()
  assert(ms === local, 'resolveOnce wall clock local')
}

// ── resolveOnceFireAtMs: wall clock with TZ (Asia/Shanghai) ──
{
  // 2025-06-15T10:00 Asia/Shanghai = 2025-06-15T02:00Z (UTC+8)
  const ms = resolveOnceFireAtMs('2025-06-15T10:00', 'Asia/Shanghai', 0)
  const expected = Date.UTC(2025, 5, 15, 2, 0, 0)
  assert(ms === expected, 'resolveOnce wall clock Asia/Shanghai')
}

// ── sameCalendarDay ──
{
  const a = new Date(2025, 5, 15, 10, 0, 0).getTime()
  const b = new Date(2025, 5, 15, 23, 59, 0).getTime()
  assert(sameCalendarDay(a, b), 'sameCalendarDay same day')
}
{
  const a = new Date(2025, 5, 15, 10, 0, 0).getTime()
  const b = new Date(2025, 5, 16, 1, 0, 0).getTime()
  assert(!sameCalendarDay(a, b), 'sameCalendarDay different day')
}

// ── zonedParts: local (no TZ) ──
{
  const ms = new Date(2025, 5, 15, 10, 30, 0).getTime()
  const p = zonedParts(ms)
  assert(p.y === 2025, 'zonedParts local y=2025')
  assert(p.mo === 6, 'zonedParts local mo=6')
  assert(p.d === 15, 'zonedParts local d=15')
  assert(p.h === 10, 'zonedParts local h=10')
  assert(p.mi === 30, 'zonedParts local mi=30')
  // 2025-06-15 is Sunday
  assert(p.dow === 0, 'zonedParts local dow=0 (Sun)')
}

// ── zonedParts: explicit TZ ──
{
  // Use UTC epoch that is 2025-06-15T10:30:00Z
  const ms = Date.UTC(2025, 5, 15, 10, 30, 0)
  const p = zonedParts(ms, 'Asia/Shanghai') // UTC+8 → 18:30
  assert(p.y === 2025, 'zonedParts TZ y=2025')
  assert(p.h === 18, 'zonedParts TZ h=18')
  assert(p.mi === 30, 'zonedParts TZ mi=30')
}

// ── zonedParts: invalid TZ falls back to local ──
{
  const ms = new Date(2025, 5, 15, 10, 30, 0).getTime()
  const p = zonedParts(ms, 'Invalid/Zone')
  // Should match local
  assert(p.h === 10, 'zonedParts invalid TZ falls back local h=10')
}

// ── weekly: empty days → false ──
{
  const sched: AutomationSchedule = { kind: 'weekly', days: [], at: '09:00' }
  const now = Date.now()
  assert(!isAutomationDue(sched, now, null), 'weekly empty days → false')
}

// ── unknown kind → false ──
{
  const sched = { kind: 'bogus' } as any as AutomationSchedule
  assert(!isAutomationDue(sched, Date.now(), null), 'unknown kind → false')
}

// ── daily: invalid dailyAt → false ──
{
  const sched: AutomationSchedule = { kind: 'daily', dailyAt: 'bad' }
  assert(!isAutomationDue(sched, Date.now(), null), 'daily invalid HH:mm → false')
}

// ── resolveOnceFireAtMs: invalid string → null ──
{
  assert(resolveOnceFireAtMs('not-a-date', undefined, 0) === null, 'resolveOnce invalid → null')
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
