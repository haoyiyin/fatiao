#!/usr/bin/env node
/**
 * agentIpc mounts selfcheck — run:
 *   node apps/desktop/src/main/agent/agentIpc.mounts.selfcheck.mjs
 *
 * Imports the REAL pure mounts module (./mounts.ts) + capabilityRegistry via
 * a resolve hook mapping extensionless relative specifiers to `.ts`. No
 * electron is loaded (mounts.ts → capabilityRegistry → pluginsStore is pure
 * fs). Builds two temp dataRoots with on-disk plugins to exercise the
 * enabled-plugin allowlist for non-kb mount types.
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { MountsSchema, normalizeMounts } = await import('./mounts.ts')

// ── temp dataRoots ──
function makeDataRoot(withSlackDeclared) {
  const root = mkdtempSync(join(tmpdir(), 'fatiao-mounts-'))
  const slug = withSlackDeclared ? 'slack-plugin' : 'plain-plugin'
  const dir = join(root, 'agent', 'plugins', slug)
  mkdirSync(dir, { recursive: true })
  const manifest = {
    id: slug,
    name: slug,
    version: '1.0.0',
    api: 2,
    bricks: ['tools'],
    ...(withSlackDeclared ? { capabilities: { sessionAttachments: ['slack'] } } : {}),
  }
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest))
  writeFileSync(join(dir, 'tools.json'), '[]')
  return root
}

const drDeclared = makeDataRoot(true)
const drPlain = makeDataRoot(false)

let failed = 0
function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}
function eq(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}

try {
  // ── MountsSchema (zod) ──
  check(MountsSchema.safeParse({ kb: ['a', 'b'] }).success === true, 'MountsSchema accepts mounts.kb')
  check(MountsSchema.safeParse(undefined).success === true, 'MountsSchema accepts missing mounts')
  check(MountsSchema.safeParse({ slack: {} }).success === true, 'MountsSchema accepts opaque non-kb mount')

  // ── mounts.kb accepted (single kb path) ──
  {
    const r = normalizeMounts({ kb: ['a', 'b'] }, undefined, drPlain)
    check(r.ok === true, 'mounts.kb normalizes ok')
    check(r.ok && eq(r.kbIds, ['a', 'b']), 'mounts.kb collapses into kbIds')
  }

  // ── legacy knowledgeBaseIds still works (single kb path) ──
  {
    const r = normalizeMounts(undefined, ['x'], drPlain)
    check(r.ok === true, 'legacy knowledgeBaseIds normalizes ok')
    check(r.ok && eq(r.kbIds, ['x']), 'legacy knowledgeBaseIds collapses into kbIds')
  }

  // ── declared mountType accepted ──
  {
    const r = normalizeMounts({ slack: { token: 't' } }, undefined, drDeclared)
    check(r.ok === true, 'declared mountType (slack) accepted by enabled plugin')
  }

  // ── non-kb unknown → E_MOUNT_UNKNOWN (dataRoot with no declaring plugin) ──
  {
    const r = normalizeMounts({ unknownX: {} }, undefined, drPlain)
    check(r.ok === false, 'non-kb unknown mount rejected')
    check(r.ok === false && r.fatiaoCode === 'E_MOUNT_UNKNOWN', 'non-kb unknown → E_MOUNT_UNKNOWN')
  }

  // ── unknown mount with no dataRoot → allowed (all mount types open) ──
  {
    const r = normalizeMounts({ unknownX: {} }, undefined, undefined)
    check(r.ok === true, 'unknown mount allowed when dataRoot undefined')
  }

  // ── declared mount rejected when no enabled plugin declares it ──
  {
    const r = normalizeMounts({ slack: {} }, undefined, drPlain)
    check(r.ok === false && r.fatiaoCode === 'E_MOUNT_UNKNOWN', 'slack rejected without declaring plugin')
  }
} finally {
  rmSync(drDeclared, { recursive: true, force: true })
  rmSync(drPlain, { recursive: true, force: true })
}

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
