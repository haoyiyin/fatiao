#!/usr/bin/env node
/**
 * pluginHost/messageIpc selfcheck — run:
 *   node apps/desktop/src/main/pluginHost/messageIpc.selfcheck.mjs
 *
 * Verifies the fail-closed messageStream capability gate (messageStreamGateAllows)
 * and the zod card validation (parseMessagePush).
 *   - gate: some enabled plugin declares messageStream:true → allow; else deny.
 *   - no dataRoot → open (dev/test, no user data dir).
 *   - zod: title ≤200, body ≤4000, level enum info/warn/error default info.
 * Each scenario gets an isolated dataRoot so the global union (ANY enabled
 * plugin grants) stays unambiguous.
 *
 * Imports the REAL messageIpc.ts + capabilityRegistry.ts via the node
 * typeless ESM resolve hook (same mechanism as composerIpc.selfcheck.mjs).
 */
import { registerHooks } from 'node:module'
import { join as joinPath } from 'node:path'
import { pathToFileURL } from 'node:url'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(
        pathToFileURL(joinPath(process.cwd(), 'packages/shared/src/index.ts')).href,
        context,
      )
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { messageStreamGateAllows, parseMessagePush } = await import('./messageIpc.ts')
const { setPluginDisabledKey } = await import('../pluginsStore.ts')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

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
  writeFileSync(join(dir, 'ui', 'client.js'), 'return (ctx) => null\n')
  if (disabled) setPluginDisabledKey(dataRoot, slug, true)
}

function scenario(name, packs, fn) {
  const dr = mkdtempSync(join(tmpdir(), `fatiao-message-${name}-`))
  for (const p of packs) writePack(dr, p.slug, p)
  try {
    fn(dr)
  } finally {
    rmSync(dr, { recursive: true, force: true })
  }
}

// ── no dataRoot → open (dev/test, no user data dir) ──
check('no dataRoot: gate open', messageStreamGateAllows(undefined) === true)

// ── enabled messageStream plugin → allow ──
scenario('on', [{ slug: 'p', capabilities: { messageStream: true } }], (dr) => {
  check('on: gate allows', messageStreamGateAllows(dr) === true)
})

// ── no messageStream capability → deny ──
scenario('off', [{ slug: 'p', capabilities: { composer: { draft: 'rw', attachments: true } } }], (dr) => {
  check('off: gate denies (no messageStream)', messageStreamGateAllows(dr) === false)
})

// ── disabled messageStream plugin → deny ──
scenario('disabled', [{ slug: 'p', capabilities: { messageStream: true }, disabled: true }], (dr) => {
  check('disabled: gate denies', messageStreamGateAllows(dr) === false)
})

// ── corrupt manifest dir alongside a valid pack → no crash, grants through valid ──
scenario('corrupt', [{ slug: 'good', capabilities: { messageStream: true } }], (dr) => {
  const corruptDir = join(dr, 'agent', 'plugins', 'corrupt')
  mkdirSync(corruptDir, { recursive: true })
  writeFileSync(join(corruptDir, 'plugin.json'), '{ this is not valid json')
  let crashed = false
  let result = false
  try {
    result = messageStreamGateAllows(dr)
  } catch {
    crashed = true
  }
  check('gate no throw with corrupt manifest dir present', !crashed)
  check('gate still grants through valid pack next to corrupt', result === true)
})

// ── zod card validation ──
check('zod: valid card ok', parseMessagePush({ card: { body: 'hi' } }).ok === true)
check('zod: level defaults to info', parseMessagePush({ card: { body: 'hi' } }).card?.level === 'info')
check('zod: level passthrough', parseMessagePush({ card: { body: 'x', level: 'warn' } }).card?.level === 'warn')
check('zod: title optional', parseMessagePush({ card: { title: 'T', body: 'x' } }).ok === true)
check(
  'zod: body >4000 rejected',
  parseMessagePush({ card: { body: 'x'.repeat(4001) } }).ok === false,
)
check(
  'zod: title >200 rejected',
  parseMessagePush({ card: { title: 't'.repeat(201), body: 'x' } }).ok === false,
)
check('zod: missing body rejected', parseMessagePush({ card: { title: 't' } }).ok === false)
check(
  'zod: bad level rejected',
  parseMessagePush({ card: { body: 'x', level: 'panic' } }).ok === false,
)
check('zod: missing card rejected', parseMessagePush({}).ok === false)

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
