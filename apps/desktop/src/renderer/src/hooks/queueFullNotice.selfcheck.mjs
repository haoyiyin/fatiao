// Run: node apps/desktop/src/renderer/src/hooks/queueFullNotice.selfcheck.mjs
//
// QA10 W2-B (mac R2-B13): the queue-cap notice rendered Chinese in an ENGLISH UI.
//
// Main emits the cap in three places —
//   · src/main/agentIpc.ts              sandbox native queue `reason === 'full'`
//   · src/main/agent/runRegistry.ts     mirror FIFO queue at MAX_SESSION_QUEUE
//   · src/main/agent/residentSessions.ts  inproc native queue at the cap
// — each shaped `{ ok: false, message: '会话排队已满（最多 8 条）' }`. The renderer's
// `friendlyAgentError` (useAgentBridge.ts) localizes ONLY a payload whose
// `fatiaoCode` is in `ERR_KEYS`; with no code it prints `event.message` verbatim,
// i.e. the zh string, whatever the UI locale (`t()` in i18n.ts resolves
// `chat.err.<code>` from the zh/en base table).
//
// The fix is a code, not a new string: every site keeps the zh `message` (logs and
// non-UI consumers read it) and adds `fatiaoCode: 'E_QUEUE_FULL'`. There is a
// fourth hop: runRegistry's verdict is re-wrapped by submitGoal's `enqueueAwait()`
// (`resolve({ ok: false, message: enqResult.message })`), which silently DROPPED
// any code — so that forwarder must copy it too, otherwise the runRegistry site
// is dead weight for the UI.
//
// This guard is TEXT-ONLY by design: main and the bridge both pull in electron /
// React and cannot be imported under plain node. Rules 1-4 pin every hop of the
// chain; rule 5 re-executes the renderer's own lookup against the PARSED source
// (ERR_KEYS + the en/zh tables), so the assertion is about the text a user sees,
// not only about substrings; rule 6 proves each rule can go red — a guard that
// cannot fail proves nothing.
//
// Every failure carries `file:line` context. Paths are env-overridable
// (FATIAO_AGENTIPC_SRC / FATIAO_RUNREGISTRY_SRC / FATIAO_RESIDENT_SRC /
// FATIAO_BRIDGE_SRC / FATIAO_I18N_SRC) so the guard can be aimed at a mutated copy.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const APPS_DESKTOP = resolve(here, '../../../..')

const PATHS = {
  agentIpc: process.env['FATIAO_AGENTIPC_SRC'] || join(APPS_DESKTOP, 'src/main/agentIpc.ts'),
  runRegistry: process.env['FATIAO_RUNREGISTRY_SRC'] || join(APPS_DESKTOP, 'src/main/agent/runRegistry.ts'),
  residentSessions: process.env['FATIAO_RESIDENT_SRC'] || join(APPS_DESKTOP, 'src/main/agent/residentSessions.ts'),
  bridge: process.env['FATIAO_BRIDGE_SRC'] || join(here, 'useAgentBridge.ts'),
  i18n: process.env['FATIAO_I18N_SRC'] || join(here, '../i18n/i18n.ts'),
}

const ZH_MARK = '会话排队已满'
const CODE = 'E_QUEUE_FULL'
const I18N_KEY = `chat.err.${CODE}`
const CODE_FIELD = `fatiaoCode: '${CODE}'`
/** The exact zh payload main builds (the string the EN UI used to print). */
const ZH_RAW = `${ZH_MARK}（最多 8 条）`

const read = (p) => readFileSync(p, 'utf8')

/** `path [line N] trimmed source` — the context every failure must carry. Deliberately
 * not `path:N:` so the line never looks like grep/rg machine output to a log pipe. */
function ctx(path, lines, idx) {
  return `${path} [line ${idx + 1}] ${String(lines[idx] ?? '').trim()}`
}

function hitsOf(text, needle) {
  const lines = linesOf(text)
  return lines.map((l, i) => (l.includes(needle) ? i : -1)).filter((i) => i >= 0)
}
const linesOf = (text) => text.split('\n')

// ─────────────────────────────────────────────────────────────────────────────
// Rule 1 — each main site pairs the zh message with the locale code, in the same
// statement (message line ±3, so a multi-line object literal still passes).
// ─────────────────────────────────────────────────────────────────────────────
function assertQueueFullSite(label, path, text) {
  const lines = linesOf(text)
  const hits = hitsOf(text, ZH_MARK)
  assert.equal(
    hits.length,
    1,
    `${label}: expected exactly ONE queue-full site in ${path}, found ${hits.length}` +
      hits.map((i) => `\n  ${ctx(path, lines, i)}`).join(''),
  )
  const i = hits[0]
  const window = lines.slice(Math.max(0, i - 3), i + 4).join('\n')
  assert.ok(
    window.includes(CODE_FIELD),
    `${label}: the queue-full site must carry \`${CODE_FIELD}\` beside the zh message — without a ` +
      `code friendlyAgentError falls through to \`event.message\` and prints raw Chinese in every ` +
      `locale.\n  ${ctx(path, lines, i)}`,
  )
  return i
}

// ─────────────────────────────────────────────────────────────────────────────
// Rule 2 — the re-wrap hop must FORWARD the code, never copy only `message`.
// ─────────────────────────────────────────────────────────────────────────────
function assertForwarderCopiesCode(path, text) {
  const lines = linesOf(text)
  const hits = hitsOf(text, 'enqResult.message')
  assert.ok(hits.length > 0, `${path}: enqueueAwait forwarder ("enqResult.message") not found`)
  for (const i of hits) {
    assert.ok(
      lines[i].includes('enqResult.fatiaoCode'),
      `${path}: the runRegistry code is dropped here. Any resolve that copies \`enqResult.message\` ` +
        `must also copy \`fatiaoCode: enqResult.fatiaoCode\`, or the runRegistry queue-full site can ` +
        `never reach the locale table.\n  ${ctx(path, lines, i)}`,
    )
  }
  return hits.length
}

// ─────────────────────────────────────────────────────────────────────────────
// Rule 3 — the renderer gate: ERR_KEYS membership + the `chat.err.${code}` lookup.
// ─────────────────────────────────────────────────────────────────────────────
function extractErrKeys(path, text) {
  const start = text.indexOf('const ERR_KEYS = new Set([')
  assert.ok(start >= 0, `${path}: ERR_KEYS set declaration not found`)
  const end = text.indexOf('])', start)
  assert.ok(end > start, `${path}: ERR_KEYS set is unterminated`)
  return new Set([...text.slice(start, end).matchAll(/'([A-Za-z0-9_]+)'/g)].map((m) => m[1]))
}

function assertBridgeGate(path, text, errKeys) {
  assert.ok(
    errKeys.has(CODE),
    `${path}: ERR_KEYS must contain '${CODE}'. friendlyAgentError localizes ONLY codes in this closed ` +
      'set; an unknown code falls back to the raw main message.',
  )
  assert.ok(
    /chat\.err\.\$\{code\}/.test(text),
    `${path}: friendlyAgentError must resolve the code as \`chat.err.${'{code}'}\` through t() — a set ` +
      'entry whose key no dictionary ships would render the bare key.',
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Rule 4 — i18n.ts: Key union + the zh base table + the en base table.
// ─────────────────────────────────────────────────────────────────────────────
function assertI18n(path, text) {
  const lines = linesOf(text)
  const union = hitsOf(text, `| '${I18N_KEY}'`)
  assert.equal(
    union.length,
    1,
    `${path}: MessageKey union must declare \`| '${I18N_KEY}'\` exactly once (found ${union.length})` +
      union.map((i) => `\n  ${ctx(path, lines, i)}`).join(''),
  )
  const zhDict = hitsOf(text, 'const zh: Record<MessageKey, string> = {')
  const enDict = hitsOf(text, 'const en: Record<MessageKey, string> = {')
  assert.equal(zhDict.length, 1, `${path}: expected exactly one zh base dictionary`)
  assert.equal(enDict.length, 1, `${path}: expected exactly one en base dictionary`)
  assert.ok(zhDict[0] < enDict[0], `${path}: zh base dictionary must precede the en one`)

  const entryLine = (from, to) => {
    for (let i = from; i < to; i++) if (lines[i].trim().startsWith(`'${I18N_KEY}':`)) return i
    return -1
  }
  const zhLine = entryLine(zhDict[0], enDict[0])
  const enLine = entryLine(enDict[0], lines.length)
  assert.ok(zhLine >= 0, `${path}: '${I18N_KEY}' missing from the zh base dictionary`)
  assert.ok(enLine >= 0, `${path}: '${I18N_KEY}' missing from the en base dictionary`)
  const quoted = (idx) => {
    const after = lines[idx].split(`'${I18N_KEY}':`)[1] ?? ''
    return /'([^']*)'/.exec(after)?.[1] ?? ''
  }
  const zhVal = quoted(zhLine)
  const enVal = quoted(enLine)
  assert.ok(
    /队列已满/.test(zhVal),
    `${ctx(path, lines, zhLine)}: zh entry must be a 「队列已满…」 line, got ${JSON.stringify(zhVal)}`,
  )
  assert.equal(
    enVal,
    'Queue full (max 8)',
    `${ctx(path, lines, enLine)}: en entry must read exactly "Queue full (max 8)" (same wording as ` +
      `'queue.full'), got ${JSON.stringify(enVal)}`,
  )
  return { zhVal, enVal, zhLine, enLine }
}

// ─────────────────────────────────────────────────────────────────────────────
// Rule 5 — behavior: friendlyAgentError + i18n `t()` re-executed against the
// parsed source. This is the assertion that means "the EN UI reads EN".
// ─────────────────────────────────────────────────────────────────────────────
function makeFriendly(errKeys, zhVal, enVal) {
  return function friendly(locale, event) {
    const code = event.fatiaoCode?.trim()
    if (code && errKeys.has(code)) {
      // i18n.t(): zh users get the zh base table, every other locale the en one
      // (see i18n.ts `const base = (locale === 'zh' ? zh : en)`).
      return locale === 'zh' ? zhVal : enVal
    }
    const msg = event.message?.trim()
    if (msg) return msg
    return 'Failed'
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Rule 6 — mutants. Every rule above must reject a broken copy.
// ─────────────────────────────────────────────────────────────────────────────
function siteSource(withCode, extraMessage = false) {
  const field = withCode ? `, ${CODE_FIELD}` : ''
  return [
    '      if (sb.reason === \'full\') {',
    `        return { ok: false, message: \`${ZH_MARK}（最多 8 条）\` }${field}`,
    '      }',
    extraMessage ? `const other = \`${ZH_MARK}\`` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

const MUTANTS = [
  ['1a main site without the code', (t) => assertQueueFullSite('mutant', 'mutant.ts', t), siteSource(false)],
  ['1b main site with a drifted code', (t) => assertQueueFullSite('mutant', 'mutant.ts', t),
    siteSource(true).replace(CODE_FIELD, "fatiaoCode: 'E_QUEUE_CAP'")],
  ['1c main site duplicated (drift)', (t) => assertQueueFullSite('mutant', 'mutant.ts', t), siteSource(true, true)],
  ['2 forwarder copies only the message', (t) => assertForwarderCopiesCode('mutant.ts', t),
    'if (!enqResult.ok) {\n  resolve({ ok: false, message: enqResult.message })\n}'],
  ['3 ERR_KEYS missing the entry', (t) => assertBridgeGate('mutant.ts', t, extractErrKeys('mutant.ts', t)),
    "const ERR_KEYS = new Set(['E_SESSION_IDLE'])\nconst k = `chat.err.${code}`"],
  ['3 ERR_KEYS present but no key template', (t) => assertBridgeGate('mutant.ts', t, extractErrKeys('mutant.ts', t)),
    "const ERR_KEYS = new Set(['E_SESSION_IDLE', 'E_QUEUE_FULL'])\nconst k = 'chat.err'"],
]

// ─────────────────────────────────────────────────────────────────────────────
// Rule 7 — W3-B: E_IPC_SENDER / E_MOUNT_UNKNOWN must localize in the EN UI.
// Both codes carry a stable fatiaoCode from main but were missing from the
// renderer's closed ERR_KEYS set, so friendlyAgentError fell through to the raw
// zh event.message. Same shape as rules 3-4, walked per code.
// ─────────────────────────────────────────────────────────────────────────────
const W3B_CODES = {
  E_IPC_SENDER: { zh: '拒绝：IPC 发送方不是主窗口', en: 'Rejected: IPC sender is not the main window' },
  E_MOUNT_UNKNOWN: { zh: '未知的挂载类型', en: 'Unknown mount type' },
}

function assertSenderMountRule(bridgePath, bridgeText, i18nPath, i18nText, errKeys) {
  assert.ok(
    /chat\.err\.\$\{code\}/.test(bridgeText),
    `${bridgePath}: friendlyAgentError must resolve the code as \`chat.err.${'{code}'}\` through t() — a set ` +
      'entry whose key no dictionary ships would render the bare key.',
  )
  const i18nLines = linesOf(i18nText)
  const zhDict = hitsOf(i18nText, 'const zh: Record<MessageKey, string> = {')
  const enDict = hitsOf(i18nText, 'const en: Record<MessageKey, string> = {')
  assert.equal(zhDict.length, 1, `${i18nPath}: expected exactly one zh base dictionary`)
  assert.equal(enDict.length, 1, `${i18nPath}: expected exactly one en base dictionary`)
  const checked = []
  for (const [code, want] of Object.entries(W3B_CODES)) {
    const key = `chat.err.${code}`
    assert.ok(
      errKeys.has(code),
      `${bridgePath}: ERR_KEYS must contain '${code}'. friendlyAgentError localizes ONLY codes in this closed ` +
        'set; an unknown code falls back to the raw main message.',
    )
    const union = hitsOf(i18nText, `| '${key}'`)
    assert.equal(
      union.length,
      1,
      `${i18nPath}: MessageKey union must declare \`| '${key}'\` exactly once (found ${union.length})` +
        union.map((i) => `\n  ${ctx(i18nPath, i18nLines, i)}`).join(''),
    )
    const at = (from, to) => {
      for (let i = from; i < to; i++) if (i18nLines[i].trim().startsWith(`'${key}':`)) return i
      return -1
    }
    const zhLine = at(zhDict[0], enDict[0])
    const enLine = at(enDict[0], i18nLines.length)
    assert.ok(zhLine >= 0, `${i18nPath}: '${key}' missing from the zh base dictionary`)
    assert.ok(enLine >= 0, `${i18nPath}: '${key}' missing from the en base dictionary`)
    const quoted = (idx) => {
      const after = i18nLines[idx].split(`'${key}':`)[1] ?? ''
      return /'([^']*)'/.exec(after)?.[1] ?? ''
    }
    assert.equal(quoted(zhLine), want.zh, `${ctx(i18nPath, i18nLines, zhLine)}: zh entry drifted`)
    assert.equal(quoted(enLine), want.en, `${ctx(i18nPath, i18nLines, enLine)}: en entry drifted`)
    assert.ok(
      !/[\u4e00-\u9fff]/.test(quoted(enLine)),
      `${ctx(i18nPath, i18nLines, enLine)}: en entry must contain NO CJK — CJK here renders Chinese in the EN UI`,
    )
    checked.push(code)
  }
  return checked.join('+')
}

function main() {
  const agentIpc = read(PATHS.agentIpc)
  const runRegistry = read(PATHS.runRegistry)
  const resident = read(PATHS.residentSessions)
  const bridge = read(PATHS.bridge)
  const i18nText = read(PATHS.i18n)

  const passed = []
  const note = (name) => passed.push(name)

  note(`1a runRegistry @ ${ctx(PATHS.runRegistry, linesOf(runRegistry), assertQueueFullSite('runRegistry.enqueue', PATHS.runRegistry, runRegistry))}`)
  note(`1b residentSessions @ ${ctx(PATHS.residentSessions, linesOf(resident), assertQueueFullSite('residentSessions.followUpResident', PATHS.residentSessions, resident))}`)
  note(`1c agentIpc @ ${ctx(PATHS.agentIpc, linesOf(agentIpc), assertQueueFullSite('agentIpc.submitGoal (sandbox full)', PATHS.agentIpc, agentIpc))}`)
  note(`2 enqueueAwait forwarder (${assertForwarderCopiesCode(PATHS.agentIpc, agentIpc)} site(s) copy the code)`)

  const errKeys = extractErrKeys(PATHS.bridge, bridge)
  assertBridgeGate(PATHS.bridge, bridge, errKeys)
  note(`3 renderer gate: ERR_KEYS has ${errKeys.size} codes incl. '${CODE}' + chat.err.\${code} lookup`)

  const dict = assertI18n(PATHS.i18n, i18nText)
  note(`4 i18n: union + zh(:${dict.zhLine + 1}) '${dict.zhVal}' + en(:${dict.enLine + 1}) '${dict.enVal}'`)

  const friendly = makeFriendly(errKeys, dict.zhVal, dict.enVal)
  const payload = { ok: false, message: ZH_RAW, fatiaoCode: CODE }
  assert.equal(friendly('en', payload), 'Queue full (max 8)', 'EN UI must read the EN table line')
  assert.equal(friendly('ja', payload), 'Queue full (max 8)', 'non-zh locales resolve through the en base table')
  assert.equal(friendly('zh', payload), dict.zhVal, 'zh UI keeps the zh line')
  assert.equal(
    friendly('en', { ok: false, message: ZH_RAW }),
    ZH_RAW,
    'a payload WITHOUT the code must still fall through to raw zh — this is exactly R2-B13',
  )
  note('5 behavior: en/ja → "Queue full (max 8)", zh → zh line, no-code → raw zh (the old bug)')

  // i18n mutants run against the REAL file text with one thing removed.
  const i18nMutants = [
    ['6a union entry removed', i18nText.replace(`  | '${I18N_KEY}'\n`, '')],
    ['6b en entry removed', i18nText.replace(`  '${I18N_KEY}': 'Queue full (max 8)',\n`, '')],
    ['6c en entry wording zh-ified', i18nText.replace(`'${I18N_KEY}': 'Queue full (max 8)'`, `'${I18N_KEY}': '队列已满（最多 8 条）'`)],
    ['6d zh entry removed', i18nText.replace(/  'chat\.err\.E_QUEUE_FULL': '队列已满（最多 8 条）',\n/, '')],
  ]
  for (const [name, text] of i18nMutants) {
    assert.notEqual(text, i18nText, `${name}: the mutant source was not produced (replace did not fire)`)
    assert.throws(() => assertI18n('mutant-i18n.ts', text), (e) => {
      assert.ok(e instanceof Error, `${name}: threw a non-error`)
      return true
    }, `${name}: assertI18n accepted a broken dictionary`)
  }
  for (const [name, check, text] of MUTANTS) {
    assert.throws(() => check(text), (e) => {
      assert.ok(e instanceof Error && e.message.length > 0, `${name}: threw a non-error`)
      return true
    }, `${name}: the guard accepted a broken copy`)
  }
  note(`6 mutants: ${MUTANTS.length + i18nMutants.length} broken copies all rejected`)

  const w3b = assertSenderMountRule(PATHS.bridge, bridge, PATHS.i18n, i18nText, errKeys)
  note(`7 W3-B sender/mount gate (${w3b}): ERR_KEYS + union + zh/en + no-CJK`)

  // Rule-7 mutants run against the REAL file texts with one thing removed.
  const w3bBridgeNoMount = bridge.replace(`  'E_MOUNT_UNKNOWN',\n`, '')
  assert.notEqual(w3bBridgeNoMount, bridge, '7 mutant source was not produced (ERR_KEYS replace did not fire)')
  assert.throws(() => assertSenderMountRule('mutant-bridge.ts', w3bBridgeNoMount, PATHS.i18n, i18nText, extractErrKeys('mutant-bridge.ts', w3bBridgeNoMount)), (e) => {
    assert.ok(e instanceof Error, '7 ERR_KEYS mutant: threw a non-error')
    return true
  }, '7 ERR_KEYS mutant: the guard accepted ERR_KEYS without E_MOUNT_UNKNOWN')
  const w3bI18nNoSenderEn = i18nText.replace(`  'chat.err.E_IPC_SENDER': 'Rejected: IPC sender is not the main window',\n`, '')
  assert.notEqual(w3bI18nNoSenderEn, i18nText, '7 mutant source was not produced (en replace did not fire)')
  assert.throws(() => assertSenderMountRule(PATHS.bridge, bridge, 'mutant-i18n.ts', w3bI18nNoSenderEn, errKeys), (e) => {
    assert.ok(e instanceof Error, '7 en mutant: threw a non-error')
    return true
  }, '7 en mutant: the guard accepted a dictionary without the en E_IPC_SENDER entry')
  note('7 mutants: ERR_KEYS-without-E_MOUNT_UNKNOWN + en-without-E_IPC_SENDER both rejected')

  console.log(`queueFullNotice.selfcheck: ALL PASS (${passed.length} groups)`)
  for (const p of passed) console.log(`  · ${p}`)
}

main()
