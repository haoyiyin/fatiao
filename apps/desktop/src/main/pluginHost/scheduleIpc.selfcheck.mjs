#!/usr/bin/env node
/**
 * scheduleIpc gate selfcheck — run:
 *   node apps/desktop/src/main/pluginHost/scheduleIpc.selfcheck.mjs
 *
 * Exercises the REAL pure gate `assertScheduleSlug` (electron-free) from
 * scheduleIpc.ts via Node typeless ESM. scheduleIpc.ts value-imports electron +
 * heavy main-process modules (agentIpc / pluginRuntime / automations/schema) at
 * top-level; those are stubbed because only assertScheduleSlug is under test.
 * The gate itself uses the REAL capabilityRegistry + pluginManifest + pluginsStore.
 *
 * Scenarios (all from a temp dataRoot):
 *   - pack lacking capabilities.schedule (enabled)     → deny
 *   - pack declaring capabilities.schedule (enabled)   → pass
 *   - schedule-declaring pack that is DISABLED         → deny
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join as joinPath } from 'node:path'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const SHARED_INDEX = pathToFileURL(joinPath(process.cwd(), 'packages/shared/src/index.ts')).href

// ESM named imports must resolve at link time, so each stub exports the exact
// names its single importer — scheduleIpc.ts — references. Types are erased at
// runtime; only values used by module-top code matter (none here — the gate is
// the only thing under test and it never touches these).
const STUBS = {
  electron:
    'export const ipcMain = { handle() {} }; export const BrowserWindow = class BrowserWindow {};',
  '../agentIpc': 'export const isTrustedSender = undefined;',
  '../pluginRuntime': 'export const getPluginToolDef = undefined;',
  '../plugins/hostBridge': 'export const invokePluginService = undefined;',
  '../automations/schema':
    'export const listPluginJobs = undefined; export const upsertPluginJob = undefined; export const removePluginJob = undefined; export const patchPluginJob = undefined; export const getPluginJob = undefined;',
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.prototype.hasOwnProperty.call(STUBS, specifier)) {
      return { url: 'virtual://stub/' + encodeURIComponent(specifier), shortCircuit: true }
    }
    if (specifier === '@fatiao/shared') {
      return { url: SHARED_INDEX, shortCircuit: true }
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

const { assertScheduleSlug } = await import('./scheduleIpc.ts')
const { listPlugins, pluginsRoot, setPluginDisabledKey } = await import('../pluginsStore.ts')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

const CLIENT = 'return (ctx) => ctx.slots.register({ name: "conversation.input.dock", id: "anchor" }, () => null)\n'

// Author a disk pack with optional `capabilities` and a ui brick so it is
// listable/loadable. assertScheduleSlug reads capabilities straight from
// plugin.json via the same manifest reader the capability gate uses.
function writePack(dataRoot, slug, { capabilities, disabled = false }) {
  const dir = join(dataRoot, 'agent', 'plugins', slug)
  mkdirSync(join(dir, 'ui'), { recursive: true })
  const manifest = {
    id: slug,
    name: slug,
    version: '1.0.0',
    api: 2,
    bricks: ['ui'],
  }
  if (capabilities) manifest.capabilities = capabilities
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2))
  writeFileSync(join(dir, 'ui', 'client.js'), CLIENT)
  if (disabled) setPluginDisabledKey(dataRoot, slug, true)
}

// ── Scenario 1: enabled pack WITHOUT capabilities.schedule → deny ──
{
  const dr = mkdtempSync(join(tmpdir(), 'fatiao-sched-1-'))
  try {
    writePack(dr, 'plain', {}) // no capabilities at all
    const r = assertScheduleSlug(dr, 'plain')
    check('S1 enabled pack lacking schedule cap → deny', r.ok === false && r.fatiaoCode === 'E_SCHEDULE_DENIED')
  } finally {
    rmSync(dr, { recursive: true, force: true })
  }
}

// ── Scenario 2: enabled pack declaring capabilities.schedule → pass ──
{
  const dr = mkdtempSync(join(tmpdir(), 'fatiao-sched-2-'))
  try {
    writePack(dr, 'timer', { capabilities: { schedule: true } })
    const r = assertScheduleSlug(dr, 'timer')
    check('S2 enabled pack declaring schedule cap → pass', r.ok === true && r.value === 'timer')
  } finally {
    rmSync(dr, { recursive: true, force: true })
  }
}

// ── Scenario 3: schedule-declaring pack that is DISABLED → deny; an enabled
// sibling with the cap still passes (isolates the disabled-slug branch) ──
{
  const dr = mkdtempSync(join(tmpdir(), 'fatiao-sched-3-'))
  try {
    writePack(dr, 'timer', { capabilities: { schedule: true } }) // enabled
    writePack(dr, 'dtimer', { capabilities: { schedule: true }, disabled: true }) // disabled
    const enabledSibling = assertScheduleSlug(dr, 'timer')
    check('S3 enabled sibling with schedule cap → pass', enabledSibling.ok === true)
    const disabledPack = assertScheduleSlug(dr, 'dtimer')
    check('S3 disabled schedule-declaring pack → deny', disabledPack.ok === false && disabledPack.fatiaoCode === 'E_SCHEDULE_DENIED')
  } finally {
    rmSync(dr, { recursive: true, force: true })
  }
}

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
