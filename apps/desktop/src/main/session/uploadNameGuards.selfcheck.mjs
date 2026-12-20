#!/usr/bin/env node
/**
 * #161 upload-name guards selfcheck — run from the repo root:
 *   node apps/desktop/src/main/session/uploadNameGuards.selfcheck.mjs
 *
 * Two measured defects (Win11 ARM64 QA round 2026-10-23):
 *   1. a 500-char name reached the user as
 *      `E_UPLOAD_FAILED` + `ENOENT: no such file or directory, open 'C:\Users\example\qa1024\r1\sessions\…\uploads\…'`
 *      — an absolute data-root path in a toast, and no length check before the write;
 *   2. `k2-trailingdot.` and `k2-colon:name.txt` were ACCEPTED (`relPath:"uploads/k2-trailingdot."`),
 *      while `CON`/`aux.txt`/`nul.txt` were correctly refused. Win32 strips the trailing dot at
 *      open time (card title ≠ file on disk) and `:` opens an NTFS alternate data stream
 *      (the file read is not the file shown).
 *
 * Drives the REAL gate (`resolveUploadName`, session/ingest.ts) and the REAL batch
 * ingest (`ingestSessionFiles`) — no re-implementation of the rules here. The name
 * gate is pure and takes the platform as an argument, so the win32-only reserved-name
 * branch is exercised on linux/mac too (product behaviour is unchanged: it is still
 * win32-only, exactly as `ingest.selfcheck.mjs` documents).
 *
 * Node typeless ESM + registerHooks: same wiring as session/ingest.selfcheck.mjs.
 */
import { registerHooks } from 'node:module'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const SHARED_INDEX = new URL('../../../../../packages/shared/src/index.ts', import.meta.url).href

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return { url: SHARED_INDEX, shortCircuit: true }
    }
    const parent = context.parentURL || ''
    const fromSource = /\.ts$/.test(parent) && !/node_modules/.test(parent)
    if (
      fromSource &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const {
  ingestSessionFiles,
  sanitizeUploadName,
  sanitizeWindowsIllegalName,
  resolveUploadName,
  isReservedUploadName,
  isUploadPathError,
  pathFreeUploadReason,
  MAX_UPLOAD_NAME_CHARS,
  MAX_UPLOAD_PATH_CHARS,
} = await import('./ingest.ts')
const {
  UPLOAD_ERR_NAME_UNUSABLE,
  UPLOAD_ERR_RESERVED_NAME,
  UPLOAD_NAME_REASON_TOO_LONG,
  UPLOAD_NAME_REASON_WRITE_FAILED,
  clipUploadName,
  UPLOAD_ERR_CODES,
} = await import('./uploadErrorText.ts')
const { setSessionsDataRoot } = await import('./store.ts')
const { setArtifactDataRoot, listArtifactMeta } = await import('../artifact/store.ts')

let failed = 0
let passed = 0
function check(name, cond, detail) {
  if (cond) {
    passed++
    console.log(`PASS  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name}${detail === undefined ? '' : `   [${detail}]`}`)
  }
}

/**
 * True when `haystack` contains any `len`-long slice of `needle` — i.e. the message
 * echoes a run of the rejected name at least that long. Checks the RUN, not the
 * whole message length: the zh fallback sentence is legitimately >60 chars.
 */
function hasRawNameSlice(haystack, needle, len) {
  const s = String(haystack)
  const n = String(needle)
  for (let i = 0; i + len <= n.length; i++) {
    if (s.includes(n.slice(i, i + len))) return true
  }
  return false
}

const enc = new TextEncoder()
const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-uploadname-'))
try {
  process.env.FATIAO_DATA_ROOT = dataRoot
  setSessionsDataRoot(dataRoot)
  setArtifactDataRoot(dataRoot)

  // ── the budget constant is DERIVED from the Win32 path budget ──
  check('MAX_UPLOAD_PATH_CHARS is the Win32 260-1 usable length', MAX_UPLOAD_PATH_CHARS === 259)
  check(
    'MAX_UPLOAD_NAME_CHARS subtracts the `uploads/` prefix',
    MAX_UPLOAD_NAME_CHARS === MAX_UPLOAD_PATH_CHARS - 'uploads/'.length,
    MAX_UPLOAD_NAME_CHARS,
  )

  // ══ (a) DEFECT 2a: `k2-trailingdot.` — Win32 strips the dot at open time ══
  // Measured before the fix: accepted, `relPath:"uploads/k2-trailingdot."`.
  {
    const v = resolveUploadName('k2-trailingdot.')
    check('(a) trailing-dot name is accepted after rewriting', v.kind === 'ok', v.kind)
    check('(a) trailing dot is gone', v.kind === 'ok' && v.name === 'k2-trailingdot', v.kind === 'ok' ? v.name : v.kind)
    check('(a) the rewrite is reported as renamed', v.kind === 'ok' && v.renamed === true)
    const ws = resolveUploadName('k2-trailingspace ')
    check('(a) trailing space is stripped too', ws.kind === 'ok' && ws.name === 'k2-trailingspace', ws.kind === 'ok' ? ws.name : ws.kind)
    check('(a) trailing space counts as renamed', ws.kind === 'ok' && ws.renamed === true)
    // nothing left after stripping ⇒ refusal, not a silent drop
    const only = resolveUploadName('...')
    check(
      '(a) a name that is ONLY trailing dots is refused, not silently skipped',
      only.kind === 'refuse' && only.envelope.fatiaoCode === UPLOAD_ERR_NAME_UNUSABLE,
      only.kind,
    )
  }

  // ══ (b) DEFECT 2b: `k2-colon:name.txt` — `:` opens an NTFS ADS ══
  {
    const v = resolveUploadName('k2-colon:name.txt')
    check('(b) colon name is rewritten, not refused', v.kind === 'ok', v.kind)
    check('(b) colon becomes underscore', v.kind === 'ok' && v.name === 'k2-colon_name.txt', v.kind === 'ok' ? v.name : v.kind)
    check('(b) the rewrite is reported as renamed', v.kind === 'ok' && v.renamed === true)
    const all = resolveUploadName('a<b>c"d|e?f*g.txt')
    check(
      '(b) every Windows-illegal char is substituted',
      all.kind === 'ok' && all.name === 'a_b_c_d_e_f_g.txt',
      all.kind === 'ok' ? all.name : all.kind,
    )
    // rule applies on EVERY platform (it is a pure function; nothing platform-gated here)
    check(
      '(b) the illegal-char pass is platform-independent',
      sanitizeWindowsIllegalName('x:y.txt').name === 'x_y.txt' &&
        sanitizeWindowsIllegalName('x:y.txt').renamed === true,
    )
    // regression: the control-char-only case keeps its old contract
    check(
      '(b) regression: traversal is still reduced to a bare name',
      sanitizeUploadName('../../evil.docx').name === 'evil.docx',
    )
    check(
      '(b) regression: a real dotfile keeps its name',
      resolveUploadName('.gitignore').kind === 'ok' && resolveUploadName('.gitignore').name === '.gitignore',
    )
  }

  // ══ (c) DEFECT 2c regression: reserved device names still refused ══
  // Product decision (#314): reserved names are refused on ALL platforms, not just
  // win32 — the name travels across machines via data-root sync, so accepting it
  // on macOS/Linux would create files unreadable on Windows.
  for (const reserved of ['CON', 'aux.txt', 'nul.txt', 'LPT1.log']) {
    const v = resolveUploadName(reserved, 'win32')
    check(
      `(c) ${reserved} still refused with E_UPLOAD_RESERVED_NAME`,
      v.kind === 'refuse' && v.envelope.fatiaoCode === UPLOAD_ERR_RESERVED_NAME,
      v.kind === 'refuse' ? v.envelope.fatiaoCode : v.kind,
    )
  }
  check('(c) stem rule: `nul.txt` refused', isReservedUploadName('nul.txt'))
  check('(c) stem rule: `.aux` is NOT reserved (dotfile)', isReservedUploadName('.aux') === false)
  for (const platform of ['linux', 'darwin']) {
    const v = resolveUploadName('CON.txt', platform)
    check(
      `(c) non-win32 (${platform}) also refuses CON.txt with E_UPLOAD_RESERVED_NAME`,
      v.kind === 'refuse' && v.envelope.fatiaoCode === UPLOAD_ERR_RESERVED_NAME,
      v.kind === 'refuse' ? v.envelope.fatiaoCode : v.kind,
    )
  }

  // ══ (d) DEFECT 1: a 500-char name is refused BEFORE the write, path-free ══
  const longName = `${'i5-nnn'.repeat(70)}.txt` // 420 + 4 = 424 chars, well over the budget
  check('(d) fixture really is 400+ chars', longName.length > 400, longName.length)
  {
    const v = resolveUploadName(longName)
    check('(d) 500-char name is refused', v.kind === 'refuse', v.kind)
    check(
      '(d) refusal carries E_UPLOAD_NAME_UNUSABLE',
      v.kind === 'refuse' && v.envelope.fatiaoCode === UPLOAD_ERR_NAME_UNUSABLE,
      v.kind === 'refuse' ? v.envelope.fatiaoCode : v.kind,
    )
    check(
      '(d) refusal reason is the short locale-neutral token',
      v.kind === 'refuse' && v.envelope.vars.reason === UPLOAD_NAME_REASON_TOO_LONG,
      v.kind === 'refuse' ? String(v.envelope.vars.reason) : v.kind,
    )
    const msg = v.kind === 'refuse' ? v.envelope.message : ''
    // The measured defect verbatim: an absolute data-root path in user-facing copy.
    check('(d) message has no `/` path separator', !msg.includes('/'), msg)
    check('(d) message has no `\\` path separator', !msg.includes('\\'), msg)
    check('(d) message has no ENOENT', !msg.includes('ENOENT'), msg)
    check('(d) message has no `sessions` segment', !msg.toLowerCase().includes('sessions'), msg)
    check('(d) message has no `uploads` segment', !msg.toLowerCase().includes('uploads'), msg)
    const run = msg.match(/.{60,}/g) ?? []
    check('(d) message has no 60+ char run of the raw name', !hasRawNameSlice(msg, longName, 60), JSON.stringify(run))
    check('(d) message still echoes a CLIPPED name', msg.includes(clipUploadName(longName)))
    check('(d) vars.name is clipped too', (v.kind === 'refuse' ? v.envelope.vars.name : '').length <= 48)
    check('(d) vars.reason is short', String(v.kind === 'refuse' ? v.envelope.vars.reason : '').length <= 32)
  }

  // ══ (d2) the write catch-all can never leak a path either (defence in depth) ══
  // Second layer: even if a name slips past the budget (deep data root), the errno
  // that comes back out of fs must not carry the absolute path.
  {
    const err = Object.assign(new Error("ENOENT: no such file or directory, open 'C:\\Users\\example\\qa1024\\r1\\sessions\\s1\\uploads\\x.txt'"), {
      code: 'ENOENT',
    })
    check('(d2) a path errno is classified as a name problem', isUploadPathError(err) === true)
    check('(d2) a volume errno is NOT a name problem', isUploadPathError(Object.assign(new Error('x'), { code: 'ENOSPC' })) === false)
    const reason = pathFreeUploadReason(err)
    check('(d2) scrubbed reason has no absolute path', !reason.includes('C:\\Users') && !reason.includes('sessions'), reason)
    check('(d2) scrubbed reason has no quoted path tail', !reason.includes("'C:"), reason)
    const enospc = pathFreeUploadReason(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }))
    check('(d2) a genuine volume error keeps a diagnosable reason', enospc.includes('no space left'), enospc)
    check('(d2) reason never empty', reason.length > 0 && enospc.length > 0, `${reason} | ${enospc}`)
  }

  // ══ (e) a name just under the budget is accepted and the file lands ══
  {
    const tail = '.txt'
    const okName = `${'a'.repeat(MAX_UPLOAD_NAME_CHARS - tail.length)}${tail}`
    check('(e) fixture is exactly at the budget', okName.length === MAX_UPLOAD_NAME_CHARS, okName.length)
    const v = resolveUploadName(okName)
    check('(e) at-budget name is accepted', v.kind === 'ok' && v.name === okName, v.kind)
    const r = await ingestSessionFiles('sess-at-budget', [{ name: okName, bytes: enc.encode('under budget') }])
    check('(e) at-budget ingest ok:true', r.ok === true, r.ok === false ? r.message : '')
    const landed = r.ok ? r.value[0]?.name : ''
    check('(e) at-budget file keeps its full name', landed === okName, String(landed).length)
    const { ensureSessionDir } = await import('./store.ts')
    const uploads = join(ensureSessionDir('sess-at-budget').absolutePath, 'uploads')
    check('(e) at-budget file is on disk', existsSync(join(uploads, okName)))
    // one char over the budget is refused (the boundary, pinned)
    const overName = `${'a'.repeat(MAX_UPLOAD_NAME_CHARS - tail.length + 1)}${tail}`
    const over = resolveUploadName(overName)
    check(
      '(e) one char over the budget is refused with the same code',
      over.kind === 'refuse' && over.envelope.fatiaoCode === UPLOAD_ERR_NAME_UNUSABLE,
      over.kind === 'refuse' ? over.envelope.fatiaoCode : over.kind,
    )
  }

  // ══ (f) the REAL batch ingest: same code, and the batch is rolled back ══
  {
    const { ensureSessionDir } = await import('./store.ts')
    const sess = 'sess-name-guard-batch'
    const uploads = join(ensureSessionDir(sess).absolutePath, 'uploads')
    check('(f) batch fixture starts empty', !existsSync(uploads) || readdirSync(uploads).length === 0)
    const r = await ingestSessionFiles(sess, [
      { name: 'first.txt', bytes: enc.encode('keep me?') },
      { name: longName, bytes: enc.encode('never written') },
    ])
    check('(f) real ingest refuses the batch', r.ok === false, r.ok === true ? 'ok:true' : '')
    check(
      '(f) real ingest returns E_UPLOAD_NAME_UNUSABLE',
      r.ok === false && r.fatiaoCode === UPLOAD_ERR_NAME_UNUSABLE,
      r.ok === false ? String(r.fatiaoCode) : 'ok:true',
    )
    const msg = r.ok === false ? String(r.message) : ''
    check('(f) real-ingest message carries no absolute path', !msg.includes(dataRoot) && !msg.includes('/'), msg)
    check('(f) real-ingest message carries no ENOENT', !msg.includes('ENOENT'), msg)
    // atomicity contract: nothing from this batch survives
    const left = existsSync(uploads) ? readdirSync(uploads) : []
    check('(f) no orphan file left behind', left.length === 0, JSON.stringify(left))
    check('(f) no ghost artifact card left behind', listArtifactMeta({ sessionId: sess }).length === 0)
    // and the same batch without the bad name succeeds afterwards (no `_1` residue)
    const retry = await ingestSessionFiles(sess, [{ name: 'first.txt', bytes: enc.encode('keep me?') }])
    check('(f) retry after the refusal succeeds', retry.ok === true)
    check(
      '(f) retry lands the plain name (no _1)',
      retry.ok === true && retry.value[0]?.name === 'first.txt' && !String(retry.value[0]?.relPath).includes('_1'),
    )
  }

  // ══ (g) rule 3: ONE shared gate, TWO call sites — no copied logic ══
  // The rule existing in two places is exactly how `k2-colon:name.txt` was accepted by
  // one path while the other path's checks drifted. Source guard on both entry points.
  {
    const ingestSrc = readFileSync(new URL('./ingest.ts', import.meta.url), 'utf8')
    const ipcSrc = readFileSync(new URL('../sessionIpc.ts', import.meta.url), 'utf8')
    check('(g) ingest.ts defines the shared gate', ingestSrc.includes('export function resolveUploadName('))
    check('(g) ingest.ts batch path uses the gate', /const verdict = resolveUploadName\(/.test(ingestSrc))
    check('(g) sessionIpc.ts picker path uses the gate', /const verdict = resolveUploadName\(/.test(ipcSrc))
    check(
      '(g) sessionIpc.ts no longer carries its own reserved-name check',
      !/process\.platform === 'win32' && WINDOWS_RESERVED_NAME\.test/.test(ipcSrc),
    )
    check(
      '(g) sessionIpc.ts no longer rewrites names with its own sanitizer call',
      !/\bsanitizeUploadName\(/.test(ipcSrc),
    )
    check(
      '(g) the illegal-char class is defined exactly once (ingest.ts)',
      (ingestSrc.match(/\[:\*\?"<>\|\]/g) ?? []).length === 1 && !/\[:\*\?"<>\|\]/.test(ipcSrc),
    )
    check('(g) new code is in the renderer-key set', UPLOAD_ERR_CODES.has(UPLOAD_ERR_NAME_UNUSABLE))
  }
} finally {
  rmSync(dataRoot, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
console.log(failed === 0 ? 'PASSED' : 'FAILED')
if (failed) process.exit(1)
