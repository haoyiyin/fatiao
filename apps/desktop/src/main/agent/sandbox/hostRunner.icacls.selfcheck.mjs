#!/usr/bin/env node
/**
 * hostRunner.icaclsFailedCount — the label-application result parser (#89).
 *
 * `icacls /T /C /setintegritylevel` exits 0 even when it wrote NOTHING: on a data
 * root the host token lacks WRITE_OWNER/SeRelabelPrivilege it prints
 * `Access is denied` + `Successfully processed 0 files; Failed processing 2 files`.
 * Judging success by exit code alone wrote `.lowil.stamp` for unlabelled dirs, so
 * every later sandboxed spawn skipped the relabel and the Low-integrity worker was
 * denied the transcript write (EPERM, reported to the user as a model failure).
 *
 * Parser only — no spawn, no electron.
 */
import assert from 'node:assert/strict'
import { icaclsFailedCount, hasAnyMandatoryLabelLine, normalizeAcl, classifyIntegrityRead } from './hostRunner.ts'

let passed = 0
function check(cond, label) {
  assert.ok(cond, label)
  passed++
  console.log(`  ok - ${label}`)
}

// The lie from the real box: nothing processed, two failures, exit code 0.
check(
  icaclsFailedCount('Successfully processed 0 files; Failed processing 2 files.\n') === 2,
  'en: reports the failure count a clean exit code hides',
)
check(
  icaclsFailedCount('processed file: C:\\x\\a.txt\nSuccessfully processed 1 files; Failed processing 0 files.') === 0,
  'en: a clean run parses as zero',
)
check(icaclsFailedCount('') === 0, 'empty output is zero, never NaN')
check(
  icaclsFailedCount('已成功处理 0 个文件；处理 2 个文件时失败。') === 2,
  'zh: localized wording still yields the count',
)
check(
  icaclsFailedCount('processed file: C:\\x\nAccess is denied.\nFailed processing 1 files.') === 1,
  'en: mixed per-file denial counts',
)
check(icaclsFailedCount('Failed processing 12 files.') === 12, 'multi-digit counts are not truncated')

// Load-bearing: the old exit-code-only check would have returned 0 here (success).
check(
  icaclsFailedCount('Successfully processed 0 files; Failed processing 2 files.') > 0,
  'the exact box output is treated as FAILURE, not success',
)


// ── the mandatory-label read must not depend on the Windows display language ──────
// `icacls` localises the integrity level ("Low Mandatory Level" / "低强制级别" / "Niedrige
// Verbindliche Ebene" / "低整合性") and never prints the S-1-16-… SID, so matching the text
// only worked for the two languages we happened to look at. The read now keys on the label
// LINE's shape — the only entry carrying (NW) — and proves "low" by re-applying Low and
// requiring the ACL to stay identical.
const LABEL_SAMPLES = {
  en: 'C:\\x NT AUTHORITY\\SYSTEM:(I)(OI)(CI)(F)\n                 Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)',
  de: 'C:\\x NT AUTHORITY\\SYSTEM:(I)(OI)(CI)(F)\n                 Verbindliche Bezeichnung\\Niedrige Verbindliche Ebene:(OI)(CI)(NW)',
  ja: 'C:\\x NT AUTHORITY\\SYSTEM:(I)(OI)(CI)(F)\n                 強制ラベル\\低整合性:(OI)(CI)(NW)',
  'zh-hant': 'C:\\x NT AUTHORITY\\SYSTEM:(I)(OI)(CI)(F)\n                 強制標籤\\低強制層級:(OI)(CI)(NW)',
  fr: 'C:\\x NT AUTHORITY\\SYSTEM:(I)(OI)(CI)(F)\n                 Étiquette obligatoire\\Niveau obligatoire faible:(OI)(CI)(NW)',
}
for (const [loc, sample] of Object.entries(LABEL_SAMPLES)) {
  check(
    hasAnyMandatoryLabelLine(sample),
    `${loc}: a mandatory-label line is recognised without reading the level word`,
  )
}
check(
  !hasAnyMandatoryLabelLine('C:\\x NT AUTHORITY\\SYSTEM:(I)(OI)(CI)(F)\n                     BUILTIN\\Administrators:(I)(OI)(CI)(F)'),
  'a plain ACL with no integrity label is NOT mistaken for a labelled dir',
)
check(
  normalizeAcl('a:(F)\n     b:(NW)') === normalizeAcl('  a:(F)\n b:(NW)'),
  'ACL comparison ignores per-line indentation (icacls wraps long entries)',
)

// ── the inherited fast path must actually fire ─────────────────────────────────────
// Re-applying Low on a child that INHERITED the label strips the `(I)` marker, so the raw
// strings differ and the whole inherited path was dead: every child dir fell through to the
// WRITE_OWNER self-heal (measured on win-arm64 Win11 ARM64 and win-x64 Win11 x64).
const DIR = 'C:\\Users\\x\\AppData\\Roaming\\Fatiao\\sessions\\20261021\\093015'
const SYSTEM = `${DIR} NT AUTHORITY\\SYSTEM:(I)(OI)(CI)(F)`
check(
  classifyIntegrityRead(
    `${DIR} NT AUTHORITY\\SYSTEM:(I)(OI)(CI)(F)\n                 Mandatory Label\\Low Mandatory Level:(I)(OI)(CI)(NW)`,
    `${DIR} NT AUTHORITY\\SYSTEM:(I)(OI)(CI)(F)\n                 Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)`,
  ) === 'low',
  'inherited (I)(OI)(CI)(NW) reads `low` after the re-apply drops the (I) marker',
)
check(
  classifyIntegrityRead(
    `${SYSTEM}\n                 Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)`,
    `${SYSTEM}\n                 Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)`,
  ) === 'low',
  'explicit (OI)(CI)(NW) reads `low`',
)
// Negative control: an explicitly Medium or High dir prints the same `(NW)` ace and the write
// rewrites it, so it must never read `low`.
check(
  classifyIntegrityRead(
    `${SYSTEM}\n                 Mandatory Label\\Medium Mandatory Level:(OI)(CI)(NW)`,
    `${SYSTEM}\n                 Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)`,
  ) === 'other',
  'an explicitly Medium label reads `other` (negative control)',
)
check(
  classifyIntegrityRead(
    `${SYSTEM}\n                 Mandatory Label\\High Mandatory Level:(NW)`,
    `${SYSTEM}\n                 Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)`,
  ) === 'other',
  'an explicitly High label reads `other` (negative control)',
)
// The default Medium directory — the overwhelming majority of dirs — has NO label line at all.
check(
  classifyIntegrityRead(`${SYSTEM}`, `${SYSTEM}`) === 'other',
  'no mandatory-label line at all reads `other` (default Medium dir)',
)
check(
  normalizeAcl('x:(CI)(OI)(NW)') === normalizeAcl('x:(OI)(CI)(NW)'),
  'ACE flag order inside one run is cosmetic',
)
check(
  normalizeAcl('x:y:(IO)(CI)(NW)') === normalizeAcl('x:y:(CI)(NW)'),
  'inherit-only markers do not change the comparison',
)

console.log(`\nhostRunner.icacls selfcheck: ${passed} passed`)
