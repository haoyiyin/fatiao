#!/usr/bin/env node
/**
 * agent/outputTruncation selfcheck — run:
 *   node apps/desktop/src/main/agent/outputTruncation.selfcheck.mjs
 *
 * QA-1029b lane B — a reply cut by the model's OUTPUT BUDGET must say so.
 *
 * Mechanism being locked: pi records the last assistant message's `stopReason`
 * (`piSession.ts`). The seats branch on `aborted` and `error` only, so
 * `stopReason === 'length'` — the provider ran out of output budget and cut the
 * reply mid-sentence — fell through to the normal `kind: 'done'` path and the
 * bubble rendered a partial answer indistinguishable from a finished one.
 *
 * Families:
 *  A  the CONSTANT — `OUTPUT_TRUNCATED_NOTICE_KEY` is exported exactly once from
 *     `modelFallback.ts` (a module importable WITHOUT electron), and equals the
 *     i18n key. The seats must IMPORT it; a duplicated literal is a failure.
 *  B  piSession.ts (in-process seat) — the `lastStopReason === 'length'` branch
 *     exists, sits AFTER the error branch and BEFORE the terminal `kind: 'done'`
 *     emit, and its diag record keeps the neighbours' exact field shape plus
 *     `truncated: true` (no invented fields).
 *  C  sandbox/agentWorker.ts (the DEFAULT product seat) — the same branch, in the
 *     same position relative to its terminal done return.
 *  D  the sliced branch EXECUTED AS SOURCE TEXT (repo convention, cf.
 *     agent/unknownToolNudge.selfcheck.mjs): `length` ⇒ exactly one
 *     `assistant_text` notice carrying the KEY and one `truncated: true` diag row;
 *     any other stopReason ⇒ nothing at all. A deleted emit line therefore reddens
 *     a BEHAVIOURAL assertion, not just a grep.
 *  E  i18n — the key is in the `MessageKey` union, zh + en both define it
 *     non-empty, and every enumerated `resources/plugins/locale-*` pack carries it
 *     in its own language. `chat.notice.modelSwitched` must still be in all of the
 *     same stores (the new key must not have displaced the old one).
 *
 * Reverse-verification (run once, expected to FAIL, then restored byte-identically
 * from a `cp` backup — see the lane report):
 *   · delete the `emit({ … })` statement from the new piSession length branch ⇒
 *     the piSession assertions redden by name.
 */
import { registerHooks } from 'node:module'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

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

const { OUTPUT_TRUNCATED_NOTICE_KEY } = await import('./modelFallback.ts')

const here = dirname(fileURLToPath(import.meta.url))
const read = (rel) => readFileSync(join(here, rel), 'utf8')
const resourcesPluginsDir = join(here, '..', '..', '..', 'resources', 'plugins')

let failed = 0
function check(name, cond, detail) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

// ── shared helpers ───────────────────────────────────────────────────────────

/** Comment-stripped view, so a MUST-NOT-HAPPEN assertion never fires on prose. */
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

/**
 * Index just past the `}` that closes the block opened by the first `{` at or
 * after `from`. Skips string literals and line comments — the branch bodies are
 * full of `'length'` / `'assistant_text'` and of braces in prose.
 */
function blockEnd(src, from) {
  let i = src.indexOf('{', from)
  if (i < 0) return -1
  let depth = 0
  let quote = ''
  for (; i < src.length; i++) {
    const c = src[i]
    if (quote) {
      if (c === '\\') i++
      else if (c === quote) quote = ''
      continue
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c
      continue
    }
    if (c === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i)
      if (nl < 0) return -1
      i = nl
      continue
    }
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) return i + 1
    }
  }
  return -1
}

/** The `if (lastStopReason === 'length') { … }` block, sliced out verbatim. */
function lengthBranch(src, ev = 'lastStopReason') {
  const at = src.indexOf(`if (${ev} === 'length') {`)
  if (at < 0) return { at: -1, text: '' }
  const end = blockEnd(src, at)
  return { at, text: end < 0 ? '' : src.slice(at, end) }
}

/** Top-level `key:` names of the object literal passed at `openIdx`. */
function objectKeys(src, openIdx) {
  const end = blockEnd(src, openIdx)
  if (end < 0) return []
  const body = src.slice(src.indexOf('{', openIdx) + 1, end - 1)
  const keys = []
  let depth = 0
  let quote = ''
  let line = ''
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    if (quote) {
      line += c
      if (c === '\\') {
        line += body[++i] ?? ''
        continue
      }
      if (c === quote) quote = ''
      continue
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c
      line += c
      continue
    }
    if (c === '{' || c === '[' || c === '(') depth++
    if (c === '}' || c === ']' || c === ')') depth--
    if (c === ',' && depth === 0) {
      keys.push(line)
      line = ''
      continue
    }
    line += c
  }
  keys.push(line)
  return keys
    .map((seg) => seg.replace(/\/\/[^\n]*/g, '').trim())
    .filter(Boolean)
    .map((seg) => {
      const m = /^(?:\.\.\.)?([A-Za-z_$][\w$]*)\s*(?::|$)/.exec(seg)
      if (m) return m[1]
      if (/^\.\.\./.test(seg)) return seg.replace(/^\.\.\./, '').replace(/\(.*$/s, '').trim()
      return seg.split(':')[0].trim()
    })
    .filter(Boolean)
}

const i18nPath = join(here, '..', '..', 'renderer', 'src', 'i18n', 'i18n.ts')
const i18nSrc = readFileSync(i18nPath, 'utf8')

/** Pull one shipped renderer dict out of i18n.ts (same trick as hostLocaleParity). */
function extractDict(startMarker) {
  const s = i18nSrc.indexOf(startMarker)
  if (s < 0) return null
  const open = i18nSrc.indexOf('{', s)
  const end = blockEnd(i18nSrc, open)
  if (open < 0 || end < 0) return null
  try {
    return Function('return ' + i18nSrc.slice(open, end))()
  } catch {
    return null
  }
}

// ════════════════════════════════════════════════════════════════════════════
// A. THE CONSTANT — exported once, importable without electron, correct value
// ════════════════════════════════════════════════════════════════════════════
console.log('── A. the notice key ──')

check(
  'A1 OUTPUT_TRUNCATED_NOTICE_KEY is the i18n key chat.notice.outputTruncated',
  OUTPUT_TRUNCATED_NOTICE_KEY === 'chat.notice.outputTruncated',
  String(OUTPUT_TRUNCATED_NOTICE_KEY),
)

const fbSrc = read('modelFallback.ts')
const fbCode = stripComments(fbSrc)
check(
  'A2 the constant is DECLARED once in modelFallback.ts (no second definition)',
  (fbCode.match(/export const OUTPUT_TRUNCATED_NOTICE_KEY\b/g) ?? []).length === 1 &&
    (fbCode.match(/\bOUTPUT_TRUNCATED_NOTICE_KEY\s*=/g) ?? []).length === 1,
  `${(fbCode.match(/\bOUTPUT_TRUNCATED_NOTICE_KEY\s*=/g) ?? []).length} assignments`,
)
check(
  'A3 it is declared beside its sibling MODEL_SWITCHED_NOTICE_KEY',
  fbSrc.indexOf('export const MODEL_SWITCHED_NOTICE_KEY') !== -1 &&
    Math.abs(
      fbSrc.indexOf('export const OUTPUT_TRUNCATED_NOTICE_KEY') -
        fbSrc.indexOf('export const MODEL_SWITCHED_NOTICE_KEY'),
    ) < 900,
)
check(
  'A4 modelFallback.ts stays importable WITHOUT electron (no electron/fs/os import)',
  !/(^|\n)\s*import[^\n]*from '(electron|fs|path|os|node:)/.test(fbSrc) && !/require\('electron'\)/.test(fbSrc),
)

// ════════════════════════════════════════════════════════════════════════════
// B. piSession.ts — the in-process seat
// ════════════════════════════════════════════════════════════════════════════
console.log('\n── B. piSession.ts ──')

const piSrc = read('piSession.ts')
const piCode = stripComments(piSrc)
const piBranch = lengthBranch(piSrc)

check("B1 piSession.ts has the `lastStopReason === 'length'` branch", piBranch.at !== -1 && piBranch.text.length > 0)

// position: after the error branch, before the terminal done emit
const piErrorAt = piSrc.indexOf("if (lastStopReason === 'error') {")
const piDoneAt = piSrc.indexOf("emit({ sessionId, runId, kind: 'done'")
check('B2 the length branch sits AFTER the error branch', piErrorAt !== -1 && piBranch.at > piErrorAt)
check(
  "B3 the length branch sits BEFORE the terminal `kind: 'done'` emit",
  piDoneAt !== -1 && piBranch.at !== -1 && piBranch.at < piDoneAt,
)

check(
  'B4 it emits an assistant_text event with noticeKey: OUTPUT_TRUNCATED_NOTICE_KEY',
  /kind:\s*'assistant_text'/.test(piBranch.text) &&
    /noticeKey:\s*OUTPUT_TRUNCATED_NOTICE_KEY\b/.test(piBranch.text),
)
check("B5 the notice event carries an empty text (copy is the renderer's job)", /text:\s*''/.test(piBranch.text))
check(
  'B6 the key is IMPORTED from ./modelFallback (never a duplicated literal)',
  /import\s*\{[^}]*\bOUTPUT_TRUNCATED_NOTICE_KEY\b[^}]*\}\s*from\s*'\.\/modelFallback'/.test(piSrc),
)
check(
  'B7 piSession.ts never inlines the key string',
  !piCode.includes('chat.notice.outputTruncated'),
)

// diag shape — same fields as its neighbours, plus truncated: true and nothing new
const piDiagAt = piBranch.text.indexOf('appendDiag(')
const piDiagKeys = piDiagAt < 0 ? [] : objectKeys(piBranch.text, piDiagAt)
const PI_ALLOWED = new Set([
  'phase',
  'sessionId',
  'runId',
  'ts',
  'terminal',
  'truncated',
  'durationMs',
  'toolStartCount',
  'assistantTextChars',
  'lastStopReason',
  'lastErrorMessage',
  'endTimeoutFields',
  'workerEndTimeoutFields',
  'fatiaoCode',
  'eventTypeCounts',
])
check(
  'B8 the branch appends ONE diag record with truncated: true',
  (piBranch.text.match(/appendDiag\(/g) ?? []).length === 1 && /\btruncated:\s*true\b/.test(piBranch.text),
  JSON.stringify(piDiagKeys),
)
check(
  "B9 the diag keeps the neighbours' field shape (toolStartCount, assistantTextChars, lastStopReason, durationMs, eventTypeCounts)",
  ['toolStartCount', 'assistantTextChars', 'lastStopReason', 'durationMs', 'eventTypeCounts'].every((k) =>
    piDiagKeys.includes(k),
  ),
  JSON.stringify(piDiagKeys),
)
check(
  'B10 the diag invents NO field beyond truncated: true',
  piDiagKeys.length > 0 && piDiagKeys.every((k) => PI_ALLOWED.has(k)),
  JSON.stringify(piDiagKeys.filter((k) => !PI_ALLOWED.has(k))),
)

// ════════════════════════════════════════════════════════════════════════════
// C. sandbox/agentWorker.ts — the seat a default-profile user runs
// ════════════════════════════════════════════════════════════════════════════
console.log('\n── C. sandbox/agentWorker.ts ──')

const workerSrc = read('sandbox/agentWorker.ts')
const workerCode = stripComments(workerSrc)
const wBranch = lengthBranch(workerSrc)

check("C1 agentWorker.ts has the `lastStopReason === 'length'` branch", wBranch.at !== -1 && wBranch.text.length > 0)

const wErrorAt = workerSrc.indexOf("if (lastStopReason === 'error') {")
const wDoneAt = workerSrc.indexOf("return workerStampEvent(sessionId, runId, { sessionId, runId, kind: 'done'")
check('C2 the worker branch sits AFTER the aborted/error chain', wErrorAt !== -1 && wBranch.at > wErrorAt)
check(
  'C3 the worker branch sits BEFORE its terminal done return',
  wDoneAt !== -1 && wBranch.at !== -1 && wBranch.at < wDoneAt,
)
check(
  'C4 it emits the same notice with the same KEY',
  /kind:\s*'assistant_text'/.test(wBranch.text) &&
    /noticeKey:\s*OUTPUT_TRUNCATED_NOTICE_KEY\b/.test(wBranch.text) &&
    /text:\s*''/.test(wBranch.text),
)
check(
  'C5 the worker imports the key from ../modelFallback (never a literal)',
  /import\s*\{[^}]*\bOUTPUT_TRUNCATED_NOTICE_KEY\b[^}]*\}\s*from\s*'\.\.\/modelFallback'/.test(workerSrc),
)
check('C6 agentWorker.ts never inlines the key string', !workerCode.includes('chat.notice.outputTruncated'))
check(
  'C7 the worker branch appends ONE diag record with truncated: true',
  (wBranch.text.match(/workerAppendDiag\(/g) ?? []).length === 1 && /\btruncated:\s*true\b/.test(wBranch.text),
)
const wDiagAt = wBranch.text.indexOf('workerAppendDiag(')
const wDiagKeys = wDiagAt < 0 ? [] : objectKeys(wBranch.text, wDiagAt)
check(
  'C8 the worker diag invents no field either (same family as its terminal rows)',
  wDiagKeys.length > 0 && wDiagKeys.every((k) => PI_ALLOWED.has(k) || k === 'kind'),
  JSON.stringify(wDiagKeys),
)
check(
  "C8b the worker diag spreads the seat's shared end fields (parity with its done row)",
  wDiagKeys.includes('workerEndTimeoutFields'),
  JSON.stringify(wDiagKeys),
)

// ════════════════════════════════════════════════════════════════════════════
// D. the sliced branches, EXECUTED — a deleted emit reddens a behaviour, not a grep
// ════════════════════════════════════════════════════════════════════════════
console.log('\n── D. the branch, executed ──')

let piWiring = null
try {
  piWiring = new Function(
    'sessionId',
    'runId',
    'emit',
    'appendDiag',
    'dataRoot',
    'durationMs',
    'toolStartCount',
    'assistantTextChars',
    'lastStopReason',
    'lastErrorMessage',
    'endTimeoutFields',
    'eventTypeCounts',
    'OUTPUT_TRUNCATED_NOTICE_KEY',
    piBranch.text,
  )
} catch (e) {
  check(`D0 piSession length branch compiles (${e.message})`, false)
}
check('D0 piSession length branch compiles as runnable code', piWiring !== null)

/** One piSession run's worth of harness: fake emit + fake appendDiag. */
function piHarness() {
  const emitted = []
  const rows = []
  const h = {
    emitted,
    rows,
    fire(stopReason, extra = {}) {
      piWiring(
        'sess-1',
        'run-A',
        (ev) => emitted.push(ev),
        (dataRoot, entry) => rows.push({ dataRoot, entry }),
        '/data/root',
        1234,
        3,
        42,
        stopReason,
        null,
        () => ({ lastErrorMessageRaw: null, timeoutSuspected: false }),
        { text_delta: 9 },
        OUTPUT_TRUNCATED_NOTICE_KEY,
      )
    },
  }
  return h
}

if (piWiring) {
  const h = piHarness()
  h.fire('length')
  const notice = h.emitted[0] ?? {}
  check('D1 length ⇒ exactly ONE event emitted', h.emitted.length === 1, String(h.emitted.length))
  check(
    'D2 that event is the assistant_text notice carrying the KEY (and empty text)',
    notice.kind === 'assistant_text' &&
      notice.noticeKey === 'chat.notice.outputTruncated' &&
      notice.text === '' &&
      notice.sessionId === 'sess-1' &&
      notice.runId === 'run-A',
    JSON.stringify(notice),
  )
  check('D3 length ⇒ exactly ONE diag row', h.rows.length === 1, String(h.rows.length))
  const row = h.rows[0]?.entry ?? {}
  check('D4 the diag row goes through the appendDiag(dataRoot, …) seam', h.rows[0]?.dataRoot === '/data/root')
  check(
    'D5 the diag row is phase:end / terminal:done with truncated: true and lastStopReason length',
    row.phase === 'end' && row.terminal === 'done' && row.truncated === true && row.lastStopReason === 'length',
    JSON.stringify(row),
  )
  check(
    'D6 the diag row carries the run accumulators (no dropped fields)',
    row.durationMs === 1234 &&
      row.toolStartCount === 3 &&
      row.assistantTextChars === 42 &&
      row.eventTypeCounts?.text_delta === 9 &&
      row.sessionId === 'sess-1' &&
      row.runId === 'run-A' &&
      typeof row.ts === 'number',
  )
  check('D7 the diag row spreads the shared end fields', 'timeoutSuspected' in row && 'lastErrorMessageRaw' in row)

  const h2 = piHarness()
  h2.fire('stop')
  check(
    'D8 a normal stop emits nothing and appends no diag row',
    h2.emitted.length === 0 && h2.rows.length === 0,
    `${h2.emitted.length}/${h2.rows.length}`,
  )
  const h3 = piHarness()
  h3.fire(undefined)
  check(
    'D9 an absent stopReason emits nothing (never a notice without evidence)',
    h3.emitted.length === 0 && h3.rows.length === 0,
  )
  const h4 = piHarness()
  h4.fire('length')
  h4.fire('length')
  check('D10 the notice is per-run deterministic, one row per run (no accumulator leak)', h4.emitted.length === 2 && h4.rows.length === 2)
}

let wWiring = null
try {
  wWiring = new Function(
    'sessionId',
    'runId',
    'emit',
    'workerAppendDiag',
    'workerEndTimeoutFields',
    'lastStopReason',
    'toolStartCount',
    'assistantTextChars',
    'OUTPUT_TRUNCATED_NOTICE_KEY',
    wBranch.text,
  )
} catch (e) {
  check(`D11 worker length branch compiles (${e.message})`, false)
}
check('D11 worker length branch compiles as runnable code', wWiring !== null)

if (wWiring) {
  const wEmitted = []
  const wRows = []
  const fireWorker = (stopReason) =>
    wWiring(
      'sess-1',
      'run-A',
      (ev) => wEmitted.push(ev),
      (entry) => wRows.push(entry),
      () => ({ lastErrorMessageRaw: null, timeoutSuspected: false }),
      stopReason,
      0,
      12,
      OUTPUT_TRUNCATED_NOTICE_KEY,
    )
  fireWorker('length')
  check('D12 worker: length ⇒ exactly ONE assistant_text notice with the KEY', wEmitted.length === 1 && wEmitted[0]?.kind === 'assistant_text' && wEmitted[0]?.noticeKey === 'chat.notice.outputTruncated')
  check('D13 worker: length ⇒ exactly ONE diag row with truncated: true', wRows.length === 1 && wRows[0]?.truncated === true, JSON.stringify(wRows))
  check(
    'D14 worker: the diag row is the done kind and keeps the shared end fields',
    wRows[0]?.kind === 'done' && wRows[0]?.phase === 'end' && 'timeoutSuspected' in (wRows[0] ?? {}),
    JSON.stringify(wRows[0]),
  )
  wEmitted.length = 0
  wRows.length = 0
  fireWorker('stop')
  check('D15 worker: a normal stop emits nothing', wEmitted.length === 0 && wRows.length === 0)
}

// ════════════════════════════════════════════════════════════════════════════
// E. i18n — the union, both dictionaries, every enumerated locale pack
// ════════════════════════════════════════════════════════════════════════════
console.log('\n── E. i18n ──')

const KEY = OUTPUT_TRUNCATED_NOTICE_KEY
const SIBLING = 'chat.notice.modelSwitched'

check(
  `E1 the MessageKey union carries '${KEY}'`,
  new RegExp(`\\|\\s*'${KEY.replace(/\./g, '\\.')}'`).test(i18nSrc),
)
check(
  `E2 the union still carries the sibling '${SIBLING}'`,
  new RegExp(`\\|\\s*'${SIBLING.replace(/\./g, '\\.')}'`).test(i18nSrc),
)

const zh = extractDict('const zh: Record<MessageKey, string> = {')
const en = extractDict('const en: Record<MessageKey, string> = {')
check('E3 the zh + en dictionaries are parseable', !!zh && !!en)

const zhCopy = zh?.[KEY]
const enCopy = en?.[KEY]
check(`E4 zh defines '${KEY}' non-empty`, typeof zhCopy === 'string' && zhCopy.length > 0, JSON.stringify(zhCopy))
check(`E5 en defines '${KEY}' non-empty`, typeof enCopy === 'string' && enCopy.length > 0, JSON.stringify(enCopy))
check(
  'E6 zh copy is the agreed sentence',
  zhCopy === '回复被模型的输出长度上限截断，可以让我接着写。',
  JSON.stringify(zhCopy),
)
check(
  'E7 en copy is the agreed sentence',
  enCopy === "The reply hit the model's output limit and was cut off — ask me to continue.",
  JSON.stringify(enCopy),
)
// copy rule: state the OUTCOME — no model names, no token counts, no jargon.
const JARGON = /token|tokens|context window|window|compact|max_tokens|GPT|Claude|Gemini|Qwen|DeepSeek|Kimi|GLM|Llama/i
check('E8 neither copy names a model, a token count or any jargon', !JARGON.test(`${zhCopy} ${enCopy}`))
check(
  'E9 the sibling key survives in both dictionaries',
  typeof zh?.[SIBLING] === 'string' && zh[SIBLING].length > 0 && typeof en?.[SIBLING] === 'string' && en[SIBLING].length > 0,
)

// every shipped locale pack — ENUMERATED from disk, never a hard-coded list
const localeDirs = readdirSync(resourcesPluginsDir)
  .filter((name) => /^locale-/.test(name) && statSync(join(resourcesPluginsDir, name)).isDirectory())
  .sort()
check('E10 at least one resources/plugins/locale-* pack was enumerated', localeDirs.length > 0, String(localeDirs.length))

for (const dir of localeDirs) {
  const code = dir.replace(/^locale-/, '')
  const file = join(resourcesPluginsDir, dir, 'hostLocales.json')
  let pack = null
  try {
    pack = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    pack = null
  }
  const value = pack?.[code]?.[KEY]
  const sibling = pack?.[code]?.[SIBLING]
  const locales = pack ? Object.keys(pack) : []
  check(
    `E11 ${dir}/hostLocales.json carries '${KEY}' (own locale, non-empty, no jargon)`,
    typeof value === 'string' && value.length > 0 && !JARGON.test(value) && JSON.stringify(locales) === JSON.stringify([code]),
    JSON.stringify(value),
  )
  check(
    `E12 ${dir}/hostLocales.json still carries '${SIBLING}'`,
    typeof sibling === 'string' && sibling.length > 0,
  )
}

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
