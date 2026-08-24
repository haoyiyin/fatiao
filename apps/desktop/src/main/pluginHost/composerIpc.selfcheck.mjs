#!/usr/bin/env node
/**
 * pluginHost/composerIpc selfcheck — run:
 *   node apps/desktop/src/main/pluginHost/composerIpc.selfcheck.mjs
 *
 * Verifies the fail-closed composer capability gate (composerGateAllows).
 * An op is allowed only when SOME enabled plugin declares the required
 * `composer` capability:
 *   - getDraft:       composer.draft is 'rw' OR 'ro'
 *   - setDraft:       composer.draft === 'rw'
 *   - pushAttachment: composer.attachments === true
 * Without a dataRoot every op is open. Corrupt manifests are skipped; disabled
 * packs are excluded. Each scenario gets an isolated dataRoot so the global
 * union (ANY enabled plugin grants) stays unambiguous.
 *
 * NOTE: the `composer` capability schema in pluginManifest.ts requires
 * `attachments` to be present whenever `composer` is declared (z.boolean(), not
 * optional). So every valid composer manifest here carries an `attachments`
 * flag (false for read-only packs). This selfcheck tests the gate, not the
 * schema; the schema constraint is reported separately.
 *
 * Imports the REAL composerIpc.ts + capabilityRegistry.ts via the node
 * typeless ESM resolve hook (same mechanism as capabilityRegistry.selfcheck.mjs).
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

const { composerGateAllows } = await import('./composerIpc.ts')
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
  const dr = mkdtempSync(join(tmpdir(), `fatiao-composer-${name}-`))
  for (const p of packs) writePack(dr, p.slug, p)
  try {
    fn(dr)
  } finally {
    rmSync(dr, { recursive: true, force: true })
  }
}

// ── no dataRoot → every op open (dev/test, no user data dir) ──
check('no dataRoot: getDraft open', composerGateAllows(undefined, 'getDraft') === true)
check('no dataRoot: setDraft open', composerGateAllows(undefined, 'setDraft') === true)
check('no dataRoot: pushAttachment open', composerGateAllows(undefined, 'pushAttachment') === true)

// ── read-only composer (attachments:false) ──
scenario('ro', [{ slug: 'p', capabilities: { composer: { draft: 'ro', attachments: false } } }], (dr) => {
  check('ro: getDraft allowed', composerGateAllows(dr, 'getDraft') === true)
  check('ro: setDraft denied', composerGateAllows(dr, 'setDraft') === false)
  check('ro: pushAttachment denied', composerGateAllows(dr, 'pushAttachment') === false)
})

// ── read-write composer (attachments:false) ──
scenario('rw', [{ slug: 'p', capabilities: { composer: { draft: 'rw', attachments: false } } }], (dr) => {
  check('rw: getDraft allowed', composerGateAllows(dr, 'getDraft') === true)
  check('rw: setDraft allowed', composerGateAllows(dr, 'setDraft') === true)
  check('rw: pushAttachment denied', composerGateAllows(dr, 'pushAttachment') === false)
})

// ── attachments-only composer (no draft) ──
scenario('att', [{ slug: 'p', capabilities: { composer: { attachments: true } } }], (dr) => {
  check('att: getDraft denied (no draft)', composerGateAllows(dr, 'getDraft') === false)
  check('att: setDraft denied (no draft)', composerGateAllows(dr, 'setDraft') === false)
  check('att: pushAttachment allowed', composerGateAllows(dr, 'pushAttachment') === true)
})

// ── present-but-empty composer (attachments:false, no draft) ──
scenario('empty', [{ slug: 'p', capabilities: { composer: { attachments: false } } }], (dr) => {
  check('empty: getDraft denied', composerGateAllows(dr, 'getDraft') === false)
  check('empty: setDraft denied', composerGateAllows(dr, 'setDraft') === false)
  check('empty: pushAttachment denied', composerGateAllows(dr, 'pushAttachment') === false)
})

// ── full composer (draft:rw + attachments:true) ──
scenario('full', [{ slug: 'p', capabilities: { composer: { draft: 'rw', attachments: true } } }], (dr) => {
  check('full: getDraft allowed', composerGateAllows(dr, 'getDraft') === true)
  check('full: setDraft allowed', composerGateAllows(dr, 'setDraft') === true)
  check('full: pushAttachment allowed', composerGateAllows(dr, 'pushAttachment') === true)
})

// ── disabled full composer → gate closed ──
scenario('disabled', [{ slug: 'p', capabilities: { composer: { draft: 'rw', attachments: true } }, disabled: true }], (dr) => {
  check('disabled: getDraft denied', composerGateAllows(dr, 'getDraft') === false)
  check('disabled: setDraft denied', composerGateAllows(dr, 'setDraft') === false)
  check('disabled: pushAttachment denied', composerGateAllows(dr, 'pushAttachment') === false)
})

// ── corrupt manifest dir alongside a valid pack → no crash ──
scenario('corrupt', [{ slug: 'good', capabilities: { composer: { draft: 'rw', attachments: true } } }], (dr) => {
  const corruptDir = join(dr, 'agent', 'plugins', 'corrupt')
  mkdirSync(corruptDir, { recursive: true })
  writeFileSync(join(corruptDir, 'plugin.json'), '{ this is not valid json')
  let crashed = false
  let result = false
  try {
    result = composerGateAllows(dr, 'getDraft')
  } catch {
    crashed = true
  }
  check('gate no throw with corrupt manifest dir present', !crashed)
  check('gate still grants through valid pack next to corrupt', result === true)
})

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
