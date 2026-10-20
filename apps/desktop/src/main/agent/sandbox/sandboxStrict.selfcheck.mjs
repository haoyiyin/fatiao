// sandboxStrict.selfcheck — sandbox mode must NEVER run the agent in an unsandboxed process.
//
// Product rule: "sandbox on" means "only inside the sandbox". When the OS refuses to give the
// worker a Low-integrity-writable root, the run STOPS with E_SANDBOX_UNAVAILABLE — it does not
// silently execute in-process (that was the old fail-open behaviour).
//
// Also pins the label oracle: a child of an already-labelled parent inherits `(OI)(CI)L`, so a
// denied re-label is NOT a failure when the read-back already shows the Low mandatory label.
//
// And pins the SELF-HEAL that follows it (measured on the ARM box): when the read-back is not
// Low, the label is repaired by granting WRITE_OWNER to the CURRENT account only, applying,
// then removing the grant again — judged by the tool's report, never by the exit code.
//
// The account is the token's SID (`whoami /user`), not `%USERDOMAIN%\%USERNAME%`: measured on the
// same box, an ssh-started shell has USERDOMAIN=WORKGROUP, so the name-based grant target resolved
// to nothing and icacls answered `No mapping between account names and security IDs was done ...
// Failed processing 1 files` (RC=1332). `icacls *<SID>` skips that translation entirely.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const workerHost = readFileSync(join(here, 'workerHost.ts'), 'utf8')
const hostRunner = readFileSync(join(here, 'hostRunner.ts'), 'utf8')

const { sandboxUsable } = await import('./workerHost.ts')
const { hasLowMandatoryLabel, icaclsMutationOk, parseWhoamiSid, healedOk } = await import(
  './hostRunner.ts'
)

assert.equal(sandboxUsable([]), true, 'non-Windows run has no labels to check')
assert.equal(sandboxUsable([{ ok: true }, { ok: true }]), true)
assert.equal(sandboxUsable([{ ok: true }, { ok: false }]), false, 'any unusable root stops the run')

// Label oracle: real icacls read-backs from the ARM box.
assert.equal(
  hasLowMandatoryLabel('Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)'),
  true,
  'en read-back with the Low label is recognised',
)
assert.equal(
  hasLowMandatoryLabel('Mandatory Label\\Medium Mandatory Level:(OI)(CI)(NW)'),
  false,
  'a Medium label is not Low',
)
assert.equal(
  hasLowMandatoryLabel('强制标签\\低强制级别:(OI)(CI)(NW)'),
  true,
  'zh read-back with the Low label is recognised',
)
assert.equal(hasLowMandatoryLabel('Access is denied.'), false, 'denial text alone proves nothing')

// Strictness in the run path: no in-process fallback, an error event, and a coded failure.
const run = workerHost.slice(workerHost.indexOf('export async function runSandboxedWorker('))
assert.match(run, /ensureLowLabel\(dr, dir\)/, 'per-run roots are judged by the effective label')
assert.match(run, /sandboxUsable\(labels\)/, 'the decision uses per-run results')
assert.ok(
  !/runPiGoal\(goal, \{ \.\.\.opts, dataRoot: dr \}\)/.test(run),
  'sandbox mode must never fall back to the in-process (unsandboxed) seat',
)
assert.ok(!/noticeKey: 'sandbox\.fallbackNotice'/.test(run), 'the old fallback notice is gone')
assert.match(run, /kind: 'error'[\s\S]{0,200}E_SANDBOX_UNAVAILABLE/, 'a failed setup emits a coded error event')
assert.match(run, /return \{ ok: false, message, fatiaoCode: 'E_SANDBOX_UNAVAILABLE' \}/, 'and returns a coded failure')

// The strict path must not depend on the pay-once stamp: a cached global stamp says nothing
// about this run's session root.
assert.match(hostRunner, /if \(markerValid\(markerPath, hash\)\)[\s\S]*?return/, 'global stamp fast path still exists')
assert.match(hostRunner, /export async function ensureLowLabel/, 'ensureLowLabel is the single label oracle')
assert.match(
  hostRunner,
  /applyLowIntegrityLabel\(dr, dir, opts\)[\s\S]{0,200}readLowIntegrityLabel\(dir\)/,
  'ensureLowLabel reads the effective label back after a denied apply',
)

// ── The mutation oracle: the tool's own report, never the exit code ──
// Measured on the ARM box: `icacls /T /C /setintegritylevel` on a dir without WRITE_OWNER
// prints `Access is denied.` + `Failed processing 1 files` and still exits 0. A mutation
// runner that trusted the exit code would call that a healed root.
assert.equal(
  icaclsMutationOk('Successfully processed 0 files; Failed processing 1 files.\n', '', false),
  false,
  'the measured "exit 0 but nothing processed" output is a FAILED mutation',
)
assert.equal(
  icaclsMutationOk('processed file: C:\\x\nSuccessfully processed 1 files; Failed processing 0 files.\n', '', false),
  true,
  'a clean icacls report with empty stderr is a successful mutation',
)
assert.equal(
  icaclsMutationOk('Successfully processed 1 files; Failed processing 0 files.\n', 'Access is denied.\n', false),
  false,
  'non-empty stderr always means failure, even with a clean report',
)
assert.equal(
  icaclsMutationOk('Successfully processed 1 files; Failed processing 0 files.\n', '', true),
  false,
  'icacls that never started (could not launch) is not a success',
)
assert.equal(icaclsMutationOk('', '', false), true, 'no output at all parses as zero failures, never NaN')
// The exit status itself must never be the verdict: a non-zero exit that still printed a clean
// report is a success, and only "icacls never launched" (string errno) is a failure.
const mutate = hostRunner.slice(
  hostRunner.indexOf('export function icaclsMutate('),
  hostRunner.indexOf('export function healedOk('),
)
assert.match(
  mutate,
  /typeof \(err as NodeJS\.ErrnoException \| null\)\?\.code === 'string'/,
  'the runner tells a spawn failure (string errno) apart from a non-zero exit',
)
assert.doesNotMatch(mutate, /ok: !err|ok: Boolean\(err\)/, 'the icacls exit status is never the success test')
// The oracle itself, pinned exactly: a zero failure count AND empty stderr — the two signals
// `icacls /C` leaves behind when it exits 0 without doing anything.
assert.match(
  hostRunner,
  /export function icaclsMutationOk\([\s\S]*?!couldNotLaunch && icaclsFailedCount\(stdout\) === 0 && stderr\.trim\(\) === ''/,
  'the mutation oracle is icaclsFailedCount === 0 && stderr.trim() === \'\'',
)

// ── The account is identified by SID, never by the environment ──
// (a) The parser accepts a real `whoami /user /fo csv /nh` line and rejects everything else.
// Fixtures only: the SID is the documented all-zero one and the name is the fixture account, so no
// real username or machine SID ever enters the repo.
const REAL_WHOAMI = '"FIXTURE_DOMAIN\\sandbox_user","S-1-5-21-0-0-0-1000"\r\n'
assert.equal(parseWhoamiSid(REAL_WHOAMI), 'S-1-5-21-0-0-0-1000', 'the second CSV field of whoami /user is the SID')
assert.equal(
  parseWhoamiSid('\r\n"FIXTURE_DOMAIN\\sandbox_user","S-1-5-21-0-0-0-1000"\n'),
  'S-1-5-21-0-0-0-1000',
  'leading blank lines / bare LF output still parse',
)
assert.equal(parseWhoamiSid(''), null, 'empty output is no SID, not an empty grant target')
assert.equal(parseWhoamiSid('\r\n'), null, 'whitespace-only output is no SID')
assert.equal(
  parseWhoamiSid('"FIXTURE_DOMAIN\\sandbox_user"\r\n'),
  null,
  'a name without a SID field is rejected — a name is exactly the target icacls could not map (1332)',
)
assert.equal(
  parseWhoamiSid('"FIXTURE_DOMAIN\\sandbox_user","WORKGROUP\\sandbox_user"\r\n'),
  null,
  'a name in the SID field is rejected, never used as `icacls *<value>`',
)
assert.equal(
  parseWhoamiSid('"FIXTURE_DOMAIN\\sandbox_user","S-1-5-21-0-0-0-1000","extra"\r\n'),
  'S-1-5-21-0-0-0-1000',
  'extra trailing CSV fields do not shift the SID field',
)
assert.equal(parseWhoamiSid('whoami: command failed\r\n'), null, 'garbage output yields no SID')
assert.equal(
  parseWhoamiSid('"FIXTURE_DOMAIN\\sandbox_user","S-1-5-21-0-0-0-1000:(WO)"\r\n'),
  null,
  'a SID with an icacls suffix is not a bare SID and is rejected',
)

// The account resolver block: the SID comes from the token, and no environment read can come back.
const accountResolver = hostRunner.slice(
  hostRunner.indexOf('export function parseWhoamiSid('),
  hostRunner.indexOf('export function icaclsMutationOk('),
)
assert.ok(accountResolver.length > 0, 'the SID resolver sits between the parser and the mutation oracle')
assert.match(accountResolver, /execFile\('whoami', \['\/user', '\/fo', 'csv', '\/nh'\]/, 'the SID comes from `whoami /user /fo csv /nh`')
assert.match(accountResolver, /export function currentAccountSid\(\): Promise<string \| null>/, 'currentAccountSid is the single account resolver')
assert.doesNotMatch(
  accountResolver,
  /process\.env\.(USERDOMAIN|USERNAME)/,
  'the measured WORKGROUP\\<user> 1332 cannot come back: the resolver never reads the environment',
)
assert.ok(
  !/export function currentAccount\(/.test(hostRunner),
  'the name-based resolver is gone, not merely unused',
)
assert.ok(
  !/\/grant[\s\S]{0,120}(Everyone|Administrators)/i.test(hostRunner),
  'the self-heal never grants Everyone or Administrators — only the current account',
)

// ── Three stages, in order: apply → read back → self-heal ──
const ensure = hostRunner.slice(
  hostRunner.indexOf('export async function ensureLowLabel('),
  hostRunner.indexOf('export function applyLowIntegrityLabel('),
)
assert.match(
  ensure,
  /applyLowIntegrityLabel\(dr, dir, opts\)[\s\S]*?readLowIntegrityLabel\(dir\)[\s\S]*?selfHealLowLabel\(dr, dir, opts\)/,
  'ensureLowLabel is staged: apply, then read back, then self-heal',
)
assert.match(ensure, /sandbox\.lowIl\.inherited/, 'an inherited Low label is reported as inherited, not healed')
assert.match(ensure, /sandbox\.lowIl\.selfHealed/, 'a successful self-heal has its own diag line')
assert.match(ensure, /sandbox\.lowIl\.missing/, 'a total failure still reports sandbox.lowIl.missing')
// Scoped to the `missing` diag itself — the `selfHealed` branch carries the same three fields.
const missingDiag = ensure.slice(ensure.indexOf("phase: 'sandbox.lowIl.missing'"))
assert.match(
  missingDiag,
  /readBack: healed\.readBack,\s*grantGranted: healed\.grantGranted,\s*grantRemoved: healed\.grantRemoved/,
  'the missing diag carries readBack / grantGranted / grantRemoved',
)
assert.match(
  ensure,
  /if \(healed\.ok\)[\s\S]*?return \{ dir, ok: true \}[\s\S]*?return \{ dir, ok: false \}/,
  'only a healed read-back is ok:true; everything else is ok:false (workerHost stops the run)',
)

// ── The self-heal always takes the grant back, and it takes it back correctly ──
const heal = hostRunner.slice(
  hostRunner.indexOf('export async function selfHealLowLabel('),
  hostRunner.indexOf('export async function ensureLowLabel('),
)
assert.match(heal, /await currentAccountSid\(\)/, 'the self-heal resolves the account from the process token, not the environment')
// (c) The literal round-1 target is gone: `%USERDOMAIN%` proved wrong under an ssh-started shell
// (`WORKGROUP\<user>` → `No mapping between account names and security IDs was done`, RC=1332).
assert.doesNotMatch(
  heal,
  /process\.env\.(USERDOMAIN|USERNAME)/,
  'the self-heal path never builds a grant target out of the environment',
)
// (b) Both icacls arguments use the explicit-SID `*<SID>` form: measured, the name form needed the
// local LSA to translate `WORKGROUP\<user>` and failed with 1332.
assert.match(
  heal,
  /const grant = await icaclsMutate\(\[dir, '\/grant', `\*\$\{account\}:\(WO\)`\]\)/,
  'WRITE_OWNER is granted to the token SID via the `*<SID>:(WO)` form',
)
// The `*` here means "SID form", not "wildcard": the grant target is the one variable and nothing
// else, and no well-known GROUP SID may appear anywhere — a widening grant would outlive the run if
// the removal ever failed. (S-1-1-0 Everyone, S-1-5-32-544 Administrators, S-1-5-32-545 Users.)
assert.doesNotMatch(
  heal,
  /\/grant[\s\S]{0,80}(Everyone|Administrators|Authenticated Users|BUILTIN)/i,
  'no group name may be handed to /grant',
)
assert.doesNotMatch(hostRunner, /S-1-1-0|S-1-5-32-544|S-1-5-32-545/, 'no well-known group SID is ever a grant target')
// (d) Measured: `icacls <dir> /remove:g <account>:(WO)` returns 1332 and removes NOTHING.
assert.match(
  heal,
  /const remove = await icaclsMutate\(\[dir, '\/remove:g', `\*\$\{account\}`\]\)/,
  'the removal is the plain `*<SID>` form — same principal, no `:(WO)`',
)
assert.doesNotMatch(heal, /\/remove:g[\s\S]{0,40}:\(WO\)/, 'the measured 1332 suffix is never added')
assert.doesNotMatch(heal, /\/remove:g[\s\S]{0,40}(Everyone|Administrators)/i, 'the removal never targets a group')
// Unconditional: the removal must not sit inside the grant/applied branch, and nothing may
// return between the grant and the removal — a failed apply must not leave a `(WO)` ACE behind.
const between = heal.slice(heal.indexOf('const grant = await icaclsMutate'), heal.indexOf('const remove = await icaclsMutate'))
assert.ok(between.length > 0, 'the grant precedes the removal')
assert.match(between, /applyLowIntegrityLabel\(dr, dir, opts\)/, 'the label is applied between grant and removal')
assert.ok(!/return /.test(between), 'no early return may skip the WRITE_OWNER removal')
assert.match(
  heal,
  /^  const remove = await icaclsMutate\(\[dir, '\/remove:g', `\*\$\{account\}`\]\)$/m,
  'the removal is a top-level statement, not nested under the grant/label branch',
)
assert.doesNotMatch(between, /if \(/, 'nothing conditionally guards the label/removal pair')
assert.match(heal, /healedOk\(readBack, grant\.ok, remove\.ok\)/, 'the self-heal verdict is the read-back, not the icacls exit code')
assert.match(heal, /const remove = await icaclsMutate\(\[dir, '\/remove:g', `\*\$\{account\}`\]\)[\s\S]*?readLowIntegrityLabel\(dir\)/, 'the verdict comes from a read-back taken after the grant was removed')
// A SID that could not be read stops the heal BEFORE any icacls runs: no grant, no removal, no
// guessed principal. `account: null` in the diag is what tells that apart from a refused grant.
assert.match(
  heal,
  /const account = await currentAccountSid\(\)\s*if \(!account\) \{\s*return \{ ok: false, account, readBack: 'unknown', grantGranted: false, grantRemoved: false \}/,
  'a missing SID degrades to "no self-heal" with account:null, never to a name-based target',
)
assert.match(
  ensure,
  /phase: 'sandbox\.lowIl\.missing'[\s\S]{0,800}account: healed\.account/,
  'the missing diag carries account, so "no SID" is distinguishable from "grant refused"',
)

// ── The healed verdict: label present AND no leftover grant ──
assert.equal(healedOk('low', true, true), true, 'label applied and the grant taken back = healed')
assert.equal(healedOk('low', true, false), false, 'a leftover WRITE_OWNER ACE is not a pass')
assert.equal(healedOk('other', true, true), false, 'a non-Low read-back is never a pass')
assert.equal(healedOk('unknown', true, true), false, 'an unreadable label is never a pass')
assert.equal(healedOk('low', false, false), true, 'when the grant itself was rejected there is no ACE to remove')

assert.ok(
  heal.indexOf("const remove = await icaclsMutate") > heal.indexOf('await applyLowIntegrityLabel(dr, dir, opts)'),
  'the grant is taken back after the label is applied (measured order)',
)

console.log('sandboxStrict.selfcheck: PASSED')
