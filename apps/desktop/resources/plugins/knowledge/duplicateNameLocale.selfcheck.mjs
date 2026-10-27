#!/usr/bin/env node
/**
 * knowledge duplicate-name error follows the UI locale — run:
 *   node apps/desktop/resources/plugins/knowledge/duplicateNameLocale.selfcheck.mjs
 *
 * L8: the create/rename duplicate-name failure is printed verbatim by the pack UI
 * (ui/client.js does `mmsg2.error(res.message)`), so while the empty-name toast
 * was already localized (`plugin.knowledge.kb.nameRequired`) the duplicate toast
 * stayed Chinese in every locale. The message is produced by backend.js, which
 * therefore has to resolve the UI locale itself (`<dataRoot>/ui-locale` →
 * FATIAO_UI_LOCALE → zh) and look the sentence up in the pack's own table.
 *
 * Drives the REAL registered `knowledge:create` / `knowledge:rename` IPC
 * handlers through a stub bridge + the in-memory runtime, once per shipped
 * locale. Mutation check: put the literal '知识库名称已存在' back in kbCreate and
 * every non-zh locale assertion goes red.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createMemoryFactory } from './kb-node/service/testDouble.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const mod = await import(pathToFileURL(join(HERE, 'backend.js')).href)
const locales = JSON.parse(readFileSync(join(HERE, 'locales.json'), 'utf8'))
const SHIPPED = ['zh', 'en', 'ja', 'ko', 'ru', 'vi', 'ar', 'es', 'zh-hant']

mod.__setKnowledgeFactoryForTest(createMemoryFactory())

let passed = 0
let failed = 0
function check(label, cond, detail) {
  if (cond) {
    passed++
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label, detail !== undefined ? `| ${JSON.stringify(detail)}` : '')
  }
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-kb-duplocale-'))
// The pack's own capability gate scans <dataRoot>/agent/plugins/*/plugin.json.
mkdirSync(join(root, 'agent', 'plugins', 'knowledge'), { recursive: true })
writeFileSync(
  join(root, 'agent', 'plugins', 'knowledge', 'plugin.json'),
  JSON.stringify({
    id: 'knowledge',
    name: 'k',
    version: '1.5.5-bundled',
    api: 2,
    bricks: ['tools'],
    capabilities: { knowledge: true, retrieval: true },
  }),
)

const ipc = new Map()
const services = new Map()
const bridge = {
  slug: 'knowledge',
  require: () => undefined,
  host: { call: async () => null },
  registerTool: () => {},
  registerService: (name, fn) => services.set(name, fn),
  registerIpcChannel: (name, fn) => ipc.set(name, fn),
  registerRetrieval: () => {},
  onLifecycle: () => {},
  emitAgentEvent: () => {},
  askRaise: () => {},
  createChildSession: () => {},
}

/** Point the pack at `locale` via the host's own contract: <dataRoot>/ui-locale. */
function useLocale(locale) {
  writeFileSync(join(root, 'ui-locale'), locale)
}

try {
  mod.register(bridge)
  await services.get('initStore')({ dataRoot: root })

  const create = (name) => ipc.get('knowledge:create')({}, { name })
  const rename = (kbId, name) => ipc.get('knowledge:rename')({}, { kbId, name })

  useLocale('zh')
  const first = await create('Notes')
  check('create on an empty store succeeds', first.ok === true, first)
  check('create returns the new KB id', typeof first.value?.id === 'string')

  // ── every shipped locale has the key and it is not the raw key ───────────
  for (const locale of SHIPPED) {
    const value = locales[locale]?.['kb.duplicateName']
    check(
      `locales.json ${locale}.kb.duplicateName is a non-empty sentence`,
      typeof value === 'string' && value.trim().length > 0 && value !== 'plugin.knowledge.kb.duplicateName',
      value,
    )
  }
  check(
    'the zh sentence is unchanged (existing toast text)',
    locales.zh['kb.duplicateName'] === '知识库名称已存在',
    locales.zh['kb.duplicateName'],
  )

  // ── the duplicate message tracks the UI locale, all 9 tables ─────────────
  for (const locale of SHIPPED) {
    useLocale(locale)
    const dup = await create('Notes')
    check(
      `create duplicate in "${locale}" → ${locales[locale]['kb.duplicateName']}`,
      dup.ok === false && dup.message === locales[locale]['kb.duplicateName'],
      dup,
    )
    check(
      `create duplicate in "${locale}" keeps fatiaoCode E_KB_DUPLICATE_NAME`,
      dup.fatiaoCode === 'E_KB_DUPLICATE_NAME',
      dup.fatiaoCode,
    )
  }

  // ── rename's duplicate path goes through the same table ──────────────────
  useLocale('zh')
  const other = await create('Other')
  check('second KB created for the rename case', other.ok === true, other)
  for (const locale of ['en', 'ja', 'ar']) {
    useLocale(locale)
    const dup = await rename(other.value.id, 'Notes')
    check(
      `rename duplicate in "${locale}" → ${locales[locale]['kb.duplicateName']}`,
      dup.ok === false && dup.message === locales[locale]['kb.duplicateName'],
      dup,
    )
  }

  // ── an English UI must not get the Chinese sentence ──────────────────────
  useLocale('en')
  const englishDup = await create('Notes')
  check(
    'English UI never sees the Chinese duplicate sentence',
    englishDup.message !== '知识库名称已存在' && /already exists/i.test(String(englishDup.message)),
    englishDup,
  )

  // ── locale tag normalisation (the file/env value is a full tag) ──────────
  check('normalizePackLocale(zh-TW) → zh-hant', mod.normalizePackLocale('zh-TW') === 'zh-hant')
  check('normalizePackLocale(zh-Hans-CN) → zh', mod.normalizePackLocale('zh-Hans-CN') === 'zh')
  check('normalizePackLocale(ja-JP) → ja', mod.normalizePackLocale('ja-JP') === 'ja')
  check('normalizePackLocale(pt-BR) → null (no such table)', mod.normalizePackLocale('pt-BR') === null)
  useLocale('ja-JP')
  check('a ja-JP ui-locale resolves to the ja table', mod.resolvePackLocale() === 'ja')
  useLocale('pt-BR')
  check('an unsupported ui-locale falls back to zh', mod.resolvePackLocale() === 'zh')
  check(
    'packCopyText on a missing key falls back to the key',
    mod.packCopyText('no.such.key', null, 'en') === 'no.such.key',
  )

  // ── the sentence is NOT hardcoded in the two throwing sites any more ─────
  const SRC = readFileSync(join(HERE, 'backend.js'), 'utf8')
  check(
    'no create/rename duplicate throw uses the Chinese literal',
    !/throw kbErr\('知识库名称已存在'/.test(SRC),
  )
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed) process.exitCode = 1
