#!/usr/bin/env node
/**
 * OAuth model-overrides selfcheck — run from the repo root:
 *   node --import tsx apps/desktop/src/main/agent/oauth/modelOverrides.selfcheck.mjs
 *
 * Why this gate exists: the picker lets a user add/hide/override models for OAuth
 * subscription providers, and those overrides land in hand-editable settings.json.
 * A regression here either (a) lets a `::` id alias another model's thinking-level
 * preference, or (b) lets one corrupt override cost the user their whole profile
 * (agentSandbox / customModels). Everything runs offline in a temp data root; the
 * ONLY files touched are under `mkdtempSync(...)` and they are removed in a finally.
 */

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  isValidOAuthModelId,
  sanitizeOAuthModelOverrides,
  mergeOAuthProviderModels,
  applyAddOAuthCustomModel,
  applyRemoveOAuthModel,
  applyRestoreOAuthModel,
} from './modelOverrides.ts'
import {
  setSettingsDataRoot,
  getMainSettings,
  setMainSettings,
  getOAuthModelOverrides,
  setOAuthModelOverrides,
} from '../../settings/store.ts'

let passed = 0
let failed = 0

function check(name, cond, extra) {
  if (cond) {
    passed += 1
    console.log(`PASS  ${name}`)
  } else {
    failed += 1
    console.error(`FAIL  ${name}${extra === undefined ? '' : ` — ${JSON.stringify(extra)}`}`)
  }
}

function checkEq(actual, expected, name) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected })
}

const roots = []
function freshRoot(tag) {
  const root = mkdtempSync(join(tmpdir(), `fatiao-oauth-overrides-${tag}-`))
  roots.push(root)
  return root
}

const clone = (v) => JSON.parse(JSON.stringify(v))

try {
  // ── 1. isValidOAuthModelId: accepts real ids, rejects separator smuggling ──
  {
    for (const id of [
      'grok-4.7',
      'x-ai/grok-4.7:batch',
      '~deepseek/deepseek-pro-latest',
      'a'.repeat(200),
    ]) {
      check(`accepts ${JSON.stringify(id.length > 40 ? `${id.slice(0, 20)}…(${id.length})` : id)}`, isValidOAuthModelId(id))
    }
    for (const [label, id] of [
      ['empty string', ''],
      ['whitespace only', '   '],
      ['"::" separator', 'foo::bar'],
      ['NUL control char', 'foo\x00bar'],
      ['newline control char', 'foo\nbar'],
      ['DEL control char', 'foo\x7fbar'],
      ['201 chars', 'a'.repeat(201)],
      ['null', null],
      ['undefined', undefined],
      ['number', 42],
      ['object', { id: 'x' }],
    ]) {
      check(`rejects ${label}`, !isValidOAuthModelId(id))
    }
  }

  // ── 2. sanitizeOAuthModelOverrides: malformed data NEVER throws ──
  {
    for (const [label, junk] of [
      ['null', null],
      ['undefined', undefined],
      ['array', [{ id: 'x' }]],
      ['string', 'garbage'],
      ['number', 42],
      ['boolean', true],
    ]) {
      let out
      let threw = null
      try {
        out = sanitizeOAuthModelOverrides(junk)
      } catch (e) {
        threw = e
      }
      check(`sanitize(${label}) does not throw`, threw === null, threw && String(threw))
      checkEq(out, {}, `sanitize(${label}) → {}`)
    }

    // valid data is kept and normalized field-by-field
    checkEq(
      sanitizeOAuthModelOverrides({
        ' grok-oauth ': {
          customModels: [{
            id: ' grok-4.7-x ',
            name: '  My Grok  ',
            api: 'openai-responses',
            reasoning: false,
            input: ['text', 'image', 'audio', 'text'],
            contextWindow: 200_000,
            maxTokens: 32_000,
            ignoredField: 'drop me',
          }],
          hiddenModelIds: [' grok-4.6 ', 'grok-4.6', 'bad::id', 42, ''],
        },
      }),
      {
        'grok-oauth': {
          customModels: [{
            id: 'grok-4.7-x',
            name: 'My Grok',
            api: 'openai-responses',
            reasoning: false,
            input: ['text', 'image'],
            contextWindow: 200_000,
            maxTokens: 32_000,
          }],
          hiddenModelIds: ['grok-4.6'],
        },
      },
      'valid overrides are trimmed, deduped and unknown fields dropped',
    )

    // every invalid FIELD is dropped individually; the entry survives
    checkEq(
      sanitizeOAuthModelOverrides({
        p: {
          customModels: [{
            id: 'm',
            api: 'bogus-api',
            contextWindow: 3_000,
            maxTokens: 'big',
            reasoning: 'yes',
            name: 42,
            input: 'text',
          }],
        },
      }),
      { p: { customModels: [{ id: 'm' }] } },
      'invalid api/limits/reasoning/name/input are stripped, the id survives',
    )

    // numeric bounds are enforced exactly
    checkEq(
      sanitizeOAuthModelOverrides({ p: { customModels: [{ id: 'lo', contextWindow: 4_096, maxTokens: 256 }] } }),
      { p: { customModels: [{ id: 'lo', contextWindow: 4_096, maxTokens: 256 }] } },
      'contextWindow/maxTokens lower bounds are inclusive',
    )
    checkEq(
      sanitizeOAuthModelOverrides({ p: { customModels: [{ id: 'hi', contextWindow: 2_000_000, maxTokens: 512_000 }] } }),
      { p: { customModels: [{ id: 'hi', contextWindow: 2_000_000, maxTokens: 512_000 }] } },
      'contextWindow/maxTokens upper bounds are inclusive',
    )
    checkEq(
      sanitizeOAuthModelOverrides({ p: { customModels: [{ id: 'over', contextWindow: 2_000_001, maxTokens: 512_001 }] } }),
      { p: { customModels: [{ id: 'over' }] } },
      'out-of-range limits are dropped',
    )
    checkEq(
      sanitizeOAuthModelOverrides({ p: { customModels: [{ id: 'float', contextWindow: 100_000.5, maxTokens: 1e309 }] } }),
      { p: { customModels: [{ id: 'float' }] } },
      'non-integer / non-finite limits are dropped',
    )

    // `::` ids can never enter the map (thinkingLevelKey injectivity)
    checkEq(
      sanitizeOAuthModelOverrides({ p: { customModels: [{ id: 'foo::bar' }, { id: '  ' }, { id: 'ok' }] } }),
      { p: { customModels: [{ id: 'ok' }] } },
      'custom entries with "::" or empty ids are dropped individually',
    )

    // duplicate custom ids: last wins, single row
    checkEq(
      sanitizeOAuthModelOverrides({ p: { customModels: [{ id: 'm', name: 'first' }, { id: ' m ', name: 'second' }] } }),
      { p: { customModels: [{ id: 'm', name: 'second' }] } },
      'duplicate custom ids collapse (last write wins)',
    )

    // hidden ids dedupe, order preserved
    checkEq(
      sanitizeOAuthModelOverrides({ p: { hiddenModelIds: ['b', 'a', 'b', 'a'] } }),
      { p: { hiddenModelIds: ['b', 'a'] } },
      'hidden ids dedupe and keep first-seen order',
    )

    // an override that sanitizes to nothing disappears; invalid providers drop
    checkEq(
      sanitizeOAuthModelOverrides({
        empty: { customModels: [{ id: 'foo::bar' }], hiddenModelIds: [] },
        broken: 'not-an-object',
        'bad::provider': { customModels: [{ id: 'm' }] },
        '  ': { customModels: [{ id: 'm' }] },
        nullish: null,
      }),
      {},
      'empty/incorrectly-typed provider entries and invalid provider keys are dropped',
    )

    // hostile nesting must not throw
    let threw = null
    try {
      sanitizeOAuthModelOverrides({ p: { customModels: [null, [], 5, { id: {} }], hiddenModelIds: 'nope' } })
    } catch (e) {
      threw = e
    }
    check('sanitize survives hostile nesting without throwing', threw === null)
  }

  // ── 3. mergeOAuthProviderModels ──
  {
    const discovered = [
      { id: 'grok-4.7', name: 'Grok 4.7', api: 'openai-responses', reasoning: true, input: ['text', 'image'], contextWindow: 500_000, maxTokens: 30_000 },
      { id: 'grok-4.6', name: 'Grok 4.6', api: 'openai-responses', reasoning: true, input: ['text', 'image'], contextWindow: 500_000, maxTokens: 30_000 },
      { id: 'grok-4.5', name: 'Grok 4.5', api: 'openai-responses', reasoning: true, input: ['text'], contextWindow: 500_000, maxTokens: 30_000 },
    ]
    const ids = (r) => r.effectiveModels.map(m => m.id)

    const plain = mergeOAuthProviderModels(discovered, undefined, 'openai-responses')
    checkEq(ids(plain), ['grok-4.7', 'grok-4.6', 'grok-4.5'], 'no overrides: every discovered model is effective')
    check('no overrides: all rows are visible discovered rows', plain.managedItems.every(i => i.source === 'discovered' && i.hidden === false))
    checkEq([plain.discoveredCount, plain.customCount, plain.hiddenCount], [3, 0, 0], 'no overrides: counts are 3/0/0')

    const hidden = mergeOAuthProviderModels(discovered, { hiddenModelIds: ['grok-4.6'] }, 'openai-responses')
    checkEq(ids(hidden), ['grok-4.7', 'grok-4.5'], 'a hidden discovered model leaves effectiveModels')
    const hiddenRow = hidden.managedItems.find(i => i.id === 'grok-4.6')
    check('a hidden discovered model stays in managedItems with hidden:true', hiddenRow && hiddenRow.hidden === true && hiddenRow.source === 'discovered')
    checkEq([hidden.discoveredCount, hidden.customCount, hidden.hiddenCount], [3, 0, 1], 'hiding one model counts as hiddenCount 1')

    const added = mergeOAuthProviderModels(discovered, { customModels: [{ id: 'grok-4.7-special' }] }, 'openai-responses')
    checkEq(ids(added), ['grok-4.7', 'grok-4.6', 'grok-4.5', 'grok-4.7-special'], 'a custom model is appended to effectiveModels')
    const customRow = added.managedItems.find(i => i.id === 'grok-4.7-special')
    checkEq(customRow, {
      id: 'grok-4.7-special',
      name: 'grok-4.7-special',
      api: 'openai-responses',
      reasoning: true,
      input: ['text', 'image'],
      contextWindow: 128_000,
      maxTokens: 16_384,
      source: 'custom',
      hidden: false,
    }, 'a custom model gets the documented defaults')
    checkEq([added.discoveredCount, added.customCount, added.hiddenCount], [3, 1, 0], 'adding a model counts as customCount 1')

    const empty = mergeOAuthProviderModels([], undefined, 'anthropic-messages')
    checkEq(empty.effectiveModels, [], 'empty discovered list yields no effective models')
    const customOnly = mergeOAuthProviderModels([], { customModels: [{ id: 'c' }] }, 'anthropic-messages')
    checkEq(customOnly.effectiveModels[0].api, 'anthropic-messages', 'an api-less custom model uses defaultApi')
    checkEq([customOnly.discoveredCount, customOnly.customCount], [0, 1], 'custom-only counts are 0/1')

    // custom entry overriding a discovered id: one row, no duplicate wire model
    const overridden = mergeOAuthProviderModels(
      discovered,
      { customModels: [{ id: 'grok-4.6', name: 'Custom 4.6', api: 'anthropic-messages' }] },
      'openai-responses',
    )
    checkEq(ids(overridden), ['grok-4.7', 'grok-4.6', 'grok-4.5'], 'overriding a discovered id does not duplicate it')
    checkEq(overridden.managedItems.filter(i => i.id === 'grok-4.6').length, 1, 'the overridden id has exactly one managed row')
    const overriddenRow = overridden.managedItems.find(i => i.id === 'grok-4.6')
    check('the custom override wins over discovered metadata', overriddenRow.source === 'custom' && overriddenRow.name === 'Custom 4.6' && overriddenRow.api === 'anthropic-messages')
    checkEq([overridden.discoveredCount, overridden.customCount, overridden.hiddenCount], [3, 1, 0], 'override counts stay accurate')

    // a custom model with a hidden id un-hides it (add-back is one operation)
    const unHidden = mergeOAuthProviderModels(
      discovered,
      { customModels: [{ id: 'grok-4.6' }], hiddenModelIds: ['grok-4.6'] },
      'openai-responses',
    )
    check('a custom model with a previously hidden id is effective', ids(unHidden).includes('grok-4.6'))
    check('the custom row is not hidden', unHidden.managedItems.find(i => i.id === 'grok-4.6').hidden === false)
    checkEq(unHidden.hiddenCount, 0, 'a hidden id replaced by a custom model is not counted as hidden')

    // duplicate / invalid discovered rows are ignored, not duplicated
    const messy = mergeOAuthProviderModels([
      ...discovered,
      { id: ' grok-4.7 ' },
      { id: 'foo::bar' },
      { id: '' },
    ], undefined, 'openai-responses')
    checkEq(ids(messy), ['grok-4.7', 'grok-4.6', 'grok-4.5'], 'duplicate and invalid discovered ids are dropped')
    checkEq(messy.discoveredCount, 3, 'discoveredCount counts unique valid discovered ids')

    // a hidden id that is not discovered does not invent a row
    const ghost = mergeOAuthProviderModels(discovered, { hiddenModelIds: ['ghost'] }, 'openai-responses')
    checkEq(ghost.managedItems.length, 3, 'hidden ids for undiscovered models create no rows')
    checkEq(ghost.hiddenCount, 0, 'hiddenCount counts actual hidden rows')
  }

  // ── 4. applyAddOAuthCustomModel: immutable upsert + un-hide ──
  {
    const base = { customModels: [{ id: 'existing', name: 'Existing' }], hiddenModelIds: ['m'] }
    const snapshot = clone(base)

    const added = applyAddOAuthCustomModel(base, { id: ' m ', name: ' New ' })
    checkEq(added, {
      customModels: [{ id: 'existing', name: 'Existing' }, { id: 'm', name: 'New' }],
    }, 'add appends a normalized custom model and removes its id from hidden')
    checkEq(base, snapshot, 'add does not mutate the input')
    check('add returns a new object', added !== base)

    const upserted = applyAddOAuthCustomModel(base, { id: 'existing', name: 'Renamed', reasoning: false })
    checkEq(upserted.customModels.filter(e => e.id === 'existing'), [{ id: 'existing', name: 'Renamed', reasoning: false }], 'add upserts by id instead of duplicating')
    checkEq(upserted.hiddenModelIds, ['m'], 'upserting an unrelated id leaves other hidden ids alone')

    const fromUndefined = applyAddOAuthCustomModel(undefined, { id: 'fresh' })
    checkEq(fromUndefined, { customModels: [{ id: 'fresh' }] }, 'add works when no overrides exist yet')

    for (const [label, input] of [
      ['empty id', { id: '' }],
      ['whitespace id', { id: '   ' }],
      ['"::" id', { id: 'foo::bar' }],
      ['control-char id', { id: 'a\x00b' }],
      ['null input', null],
    ]) {
      let threw = null
      try {
        applyAddOAuthCustomModel(undefined, input)
      } catch (e) {
        threw = e
      }
      check(`add rejects ${label} with a descriptive error`, threw instanceof Error && /Invalid OAuth model id/.test(threw.message))
    }
    checkEq(base, snapshot, 'rejected adds leave the input untouched')
  }

  // ── 5. applyRemoveOAuthModel: custom delete vs discovered hide ──
  {
    const base = { customModels: [{ id: 'custom-1' }], hiddenModelIds: ['hidden-1'] }
    const snapshot = clone(base)

    const deleted = applyRemoveOAuthModel(base, 'custom-1')
    checkEq(deleted, { next: { hiddenModelIds: ['hidden-1'] }, action: 'deleted_custom' }, 'removing a custom model deletes it')
    checkEq(base, snapshot, 'remove does not mutate the input')

    const hidden = applyRemoveOAuthModel(base, 'discovered-1')
    checkEq(hidden, { next: { customModels: [{ id: 'custom-1' }], hiddenModelIds: ['hidden-1', 'discovered-1'] }, action: 'hidden_discovered' }, 'removing a discovered model hides it')
    checkEq(base, snapshot, 'hiding does not mutate the input')

    const again = applyRemoveOAuthModel(hidden.next, 'discovered-1')
    checkEq(again.next.hiddenModelIds, ['hidden-1', 'discovered-1'], 'removing the same discovered model twice is idempotent')

    for (const bad of ['', '   ', 'foo::bar', null]) {
      let threw = null
      try {
        applyRemoveOAuthModel(undefined, bad)
      } catch (e) {
        threw = e
      }
      check(`remove rejects ${JSON.stringify(bad)}`, threw instanceof Error && /Invalid OAuth model id/.test(threw.message))
    }
  }

  // ── 6. applyRestoreOAuthModel: single and all ──
  {
    const base = { customModels: [{ id: 'c' }], hiddenModelIds: ['a', 'b', 'c2'] }
    const snapshot = clone(base)

    checkEq(
      applyRestoreOAuthModel(base, 'a'),
      { customModels: [{ id: 'c' }], hiddenModelIds: ['b', 'c2'] },
      'restore(single) removes only that hidden id',
    )
    checkEq(
      applyRestoreOAuthModel(base),
      { customModels: [{ id: 'c' }] },
      'restore(all) clears every hidden id and keeps custom models',
    )
    checkEq(
      applyRestoreOAuthModel(base, 'not-hidden'),
      { customModels: [{ id: 'c' }], hiddenModelIds: ['a', 'b', 'c2'] },
      'restoring an id that is not hidden is a no-op',
    )
    checkEq(base, snapshot, 'restore does not mutate the input')
    checkEq(
      applyRestoreOAuthModel({ hiddenModelIds: ['only'] }),
      {},
      'restore(all) on an all-hidden override yields an empty override',
    )
  }

  // ── 7. persistence through the REAL settings store ──
  {
    const root = freshRoot('persist')
    setSettingsDataRoot(root)
    const meta = { id: 'meta', name: 'Meta', baseUrl: 'https://example.test/v1', modelId: 'meta-1' }
    setMainSettings({ agentSandbox: false, customModels: [meta] })

    setOAuthModelOverrides('grok-oauth', {
      customModels: [{ id: 'grok-x', name: 'Grok X', contextWindow: 200_000 }],
      hiddenModelIds: ['grok-4.5'],
    })

    const settingsPath = join(root, 'settings.json')
    check('writing overrides creates settings.json', existsSync(settingsPath))
    let disk = JSON.parse(readFileSync(settingsPath, 'utf-8'))
    checkEq(disk.oauthModelOverrides, {
      'grok-oauth': {
        customModels: [{ id: 'grok-x', name: 'Grok X', contextWindow: 200_000 }],
        hiddenModelIds: ['grok-4.5'],
      },
    }, 'overrides reached settings.json')
    check('writing overrides preserves agentSandbox', disk.agentSandbox === false)
    checkEq(disk.customModels.map(m => m.id), ['meta'], 'writing overrides preserves customModels')

    // cold reload: the file is the source of truth
    setSettingsDataRoot(root)
    checkEq(getOAuthModelOverrides('grok-oauth'), {
      customModels: [{ id: 'grok-x', name: 'Grok X', contextWindow: 200_000 }],
      hiddenModelIds: ['grok-4.5'],
    }, 'overrides reload from disk')
    check('reloading overrides keeps agentSandbox', getMainSettings().agentSandbox === false)
    check('an unknown provider has no overrides', getOAuthModelOverrides('missing-provider') === undefined)

    // empty override prunes the provider entry so settings.json stays clean
    setOAuthModelOverrides('grok-oauth', undefined)
    disk = JSON.parse(readFileSync(settingsPath, 'utf-8'))
    check('setting undefined prunes the provider entry', !('grok-oauth' in disk.oauthModelOverrides))
    setOAuthModelOverrides('p', { customModels: [], hiddenModelIds: [] })
    disk = JSON.parse(readFileSync(settingsPath, 'utf-8'))
    check('an empty override prunes the provider entry', !('p' in disk.oauthModelOverrides))

    // a rejected write (invalid provider id) never lands
    let threw = null
    try {
      setOAuthModelOverrides('   ', { customModels: [{ id: 'x' }] })
    } catch (e) {
      threw = e
    }
    check('setOAuthModelOverrides rejects an empty provider id', threw instanceof Error)

    // invalid ids are stripped by the single writer, not persisted
    setOAuthModelOverrides('p2', { customModels: [{ id: 'foo::bar' }, { id: 'good' }] })
    disk = JSON.parse(readFileSync(settingsPath, 'utf-8'))
    checkEq(disk.oauthModelOverrides.p2, { customModels: [{ id: 'good' }] }, 'the writer sanitizes before persisting')
  }

  // ── 8. a corrupt oauthModelOverrides field costs only that field ──
  {
    const meta = { id: 'meta', name: 'Meta', baseUrl: 'https://example.test/v1', modelId: 'meta-1' }
    for (const [label, junk] of [
      ['a string', 'garbage'],
      ['an array', [{ customModels: [{ id: 'x' }] }]],
      ['a number', 42],
    ]) {
      const root = freshRoot(`junk-${label.replace(/\s+/g, '-')}`)
      writeFileSync(join(root, 'settings.json'), JSON.stringify({
        version: 2,
        agentSandbox: false,
        customModels: [meta],
        oauthModelOverrides: junk,
      }), 'utf-8')
      setSettingsDataRoot(root)
      const settings = getMainSettings()
      checkEq(settings.oauthModelOverrides, {}, `oauthModelOverrides=${label} degrades to {}`)
      check(`oauthModelOverrides=${label} keeps agentSandbox`, settings.agentSandbox === false)
      checkEq(settings.customModels.map(m => m.id), ['meta'], `oauthModelOverrides=${label} keeps customModels`)
    }

    // partially-corrupt object: valid rows survive, invalid ones are stripped
    const root = freshRoot('partial')
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      version: 2,
      agentSandbox: false,
      customModels: [meta],
      oauthModelOverrides: {
        'grok-oauth': {
          customModels: [
            { id: 'ok', name: 'Ok', contextWindow: 200_000 },
            { id: 'bad::id' },
            { id: '', name: 'no id' },
            { id: 'bad-limits', contextWindow: 1, maxTokens: 0 },
          ],
          hiddenModelIds: ['h1', 'h1', 'bad::x', 42],
        },
        'bad::provider': { customModels: [{ id: 'm' }] },
        broken: 'not-an-object',
        nullish: null,
      },
    }), 'utf-8')
    setSettingsDataRoot(root)
    const settings = getMainSettings()
    checkEq(settings.oauthModelOverrides, {
      'grok-oauth': {
        customModels: [{ id: 'ok', name: 'Ok', contextWindow: 200_000 }, { id: 'bad-limits' }],
        hiddenModelIds: ['h1'],
      },
    }, 'a partially corrupt override keeps valid rows and strips invalid ones')
    check('a corrupt override does not reset agentSandbox', settings.agentSandbox === false)
    checkEq(settings.customModels.map(m => m.id), ['meta'], 'a corrupt override does not reset customModels')
  }
} finally {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
