#!/usr/bin/env node
// Plain-node selfcheck: automation.job's documented flat schema and the port's
// historical {job:{schedule:{intervalMs}}} payload normalise to one shape.
// Run: node apps/desktop/resources/plugins/automation/upsertShape.selfcheck.mjs
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

const { normalizeUpsertJobInput } = await import(
  fileURLToPath(new URL('./backend.js', import.meta.url))
)

// Historical port shape: flat job object + schedule.intervalMs.
const portShape = normalizeUpsertJobInput({
  id: 'job-1',
  kind: 'agent',
  goal: 'summarise',
  schedule: { kind: 'interval', intervalMs: 3_600_000 },
})
assert.equal(portShape.schedule.intervalMs, 3_600_000)
assert.equal(portShape.id, 'job-1')

// Documented tool shape: nested {job:{…}} + everyMinutes.
const documented = normalizeUpsertJobInput({
  action: 'create',
  job: { kind: 'agent', goal: 'digest', schedule: { kind: 'interval', everyMinutes: 60 } },
})
assert.equal(documented.schedule.intervalMs, 3_600_000)
assert.equal(documented.goal, 'digest')

// Flat tools.json fields (job-id / schedule-kind / every-minutes) are accepted.
const flat = normalizeUpsertJobInput({
  action: 'create',
  'job-id': 'job-2',
  kind: 'agent',
  goal: 'watch',
  'schedule-kind': 'interval',
  'every-minutes': 15,
})
assert.equal(flat.id, 'job-2')
assert.equal(flat.schedule.intervalMs, 900_000)

// daily / weekly / once flat variants.
assert.deepEqual(
  normalizeUpsertJobInput({ 'schedule-kind': 'daily', at: '08:30' }).schedule,
  { kind: 'daily', dailyAt: '08:30' },
)
assert.deepEqual(
  normalizeUpsertJobInput({ 'schedule-kind': 'weekly', days: 'mon,wed,fri', at: '09:15' }).schedule,
  { kind: 'weekly', days: [1, 3, 5], at: '09:15' },
)
assert.deepEqual(
  normalizeUpsertJobInput({ 'schedule-kind': 'once', 'once-at': '2026-10-01T09:00:00Z' }).schedule,
  { kind: 'once', at: '2026-10-01T09:00:00Z' },
)

// Explicit everyMinutes on an existing schedule wins only when intervalMs is absent.
assert.equal(
  normalizeUpsertJobInput({ schedule: { kind: 'interval', intervalMs: 60_000, everyMinutes: 30 } }).schedule
    .intervalMs,
  60_000,
)
assert.equal(
  normalizeUpsertJobInput({ schedule: { kind: 'interval', every_minutes: 5 } }).schedule.intervalMs,
  300_000,
)

console.log('PASS: flat/nested job shapes and intervalMs/everyMinutes all normalise')
