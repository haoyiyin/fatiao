import { execFile } from 'child_process'
import { createHash } from 'crypto'
import { dirname, join } from 'path'
import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { invokeTool } from '../../tools/registry'
import { fromApiToolName, listBridgedToolNames } from '../piTools'
import { checkCircuit, recordResult, argsKeyOf } from '../toolCircuitBreaker'
import { evaluateTool, resolveSessionCaptureFile, isPluginInstanceTool } from '../bridgePolicy'
import { FatiaoErrorMessageZh } from '@fatiao/shared'
import { appendDiag } from '../agentDiag'
import type { AgentEvent } from '../types'
import { traceCategoryField } from '../traceEvents'
import { invokePluginTool } from '../../pluginRuntime'
import { withAgentSessionId, withAgentRunId } from '../runContext'
import {
  abortable,
  cancelHostToolCall,
  cancelHostToolCallsForRun,
  isHostToolCancelEnabled,
  trackHostToolController,
  untrackHostToolController,
} from './hostToolCancel'

// Re-exported so workerHost (and the toolCancel selfcheck) keep importing the
// cancel surface from the sandbox host module.
export { cancelHostToolCall, cancelHostToolCallsForRun }

/**
 * P1: pay-once Low-IL labeling.
 *
 * workerHost previously ran applyLowIntegrityLabel serially over 9 dirs on
 * every cold spawn — paying icacls /T 9 times per cold start. This batches
 * the persistent dirs into one parallel Promise.all and writes a stamp file
 * (Content = sha256(version + dirs)). On a later cold start the stamp is
 * read first: if it matches, every icacls call is skipped (fast path).
 *
 * privateTmp is intentionally NOT part of the stamped set (it is per-run tmp,
 * see workerHost). Only the persistent dirs are cached here.
 *
 * Concurrent cold spawns share a single in-flight Promise per dataRoot to
 * avoid an icacls storm; late callers await it then hit the fast path.
 * Failures stay non-fatal (fail-open), matching applyLowIntegrityLabel.
 */
const LOWIL_VERSION = 1

// keyed by marker path so different dataRoots don't block each other
const inFlight = new Map<string, Promise<void>>()

function lowIlHash(dirs: string[]): string {
  const h = createHash('sha256')
  h.update(String(LOWIL_VERSION))
  h.update('\0')
  h.update(dirs.join('\0'))
  return h.digest('hex')
}

function markerValid(markerPath: string, hash: string): boolean {
  try {
    return readFileSync(markerPath, 'utf8').trim() === hash
  } catch {
    return false
  }
}

function writeMarker(markerPath: string, hash: string): void {
  try {
    mkdirSync(dirname(markerPath), { recursive: true })
    writeFileSync(markerPath, hash, 'utf8')
  } catch {
    // non-fatal: fail-open, labels still applied this run
  }
}

export async function ensureLowIlLabels(dirs: string[], dataRoot: string): Promise<void> {
  const markerPath = join(dataRoot, 'agent', '.lowil.stamp')
  const hash = lowIlHash(dirs)

  if (markerValid(markerPath, hash)) {
    appendDiag(dataRoot, { phase: 'sandbox.lowIl', cached: true, parallel: dirs.length })
    return
  }

  const existing = inFlight.get(markerPath)
  if (existing) {
    await existing
    return
  }

  const run = (async () => {
    const t0 = Date.now()
    const results = await Promise.all(
      dirs.map(async (d) => {
        const dt = Date.now()
        const ok = (await ensureLowLabel(dataRoot, d)).ok
        return { dir: d, ok, ms: Date.now() - dt }
      }),
    )
    const elapsed = Date.now() - t0
    const failed = results.filter((r) => !r.ok)
    appendDiag(dataRoot, {
      phase: 'sandbox.lowIl',
      cached: false,
      parallel: dirs.length,
      timingMs: elapsed,
      perDir: results,
      failedCount: failed.length,
      ...(failed.length > 0 ? { failedDirs: failed.map((f) => f.dir) } : {}),
    })
    // Only stamp when every icacls succeeded. applyLowIntegrityLabel is
    // fail-open (never rejects), so a flaky apply that resolves(false) would
    // otherwise be cached as success and skipped on the next cold start —
    // poisoning the cache. Skip the marker so the next cold start retries.
    if (failed.length === 0) {
      writeMarker(markerPath, hash)
    }
  })()

  inFlight.set(markerPath, run)
  try {
    await run
  } finally {
    inFlight.delete(markerPath)
  }
}

/**
 * Slice 1A: host-side tool-call identity for the sandboxed-worker path.
 *
 * The worker sends its own pi `toolCallId` as `callId` (agentWorker /
 * workerPiTools: `const callId = _toolCallId || randomUUID()`), so every
 * host-synthesized row can carry the SAME id the pi stream already used for
 * that call. Copied verbatim — never regenerated, never derived from
 * name/args/order. An empty/invalid `callId` degrades to the legacy
 * markerless row (no field) rather than to a fabricated id, so a degenerate
 * producer can never stamp a shared '' key across unrelated rows.
 *
 * `call.id` (if a caller ever populated one) is left untouched: this only ever
 * ADDS `toolCallId` to the call payload. No queue / ordering changes.
 */
function toolCallIdField(callId: unknown): { toolCallId?: string } | Record<string, never> {
  const id = typeof callId === 'string' ? callId : ''
  return id ? { toolCallId: id } : {}
}

function isToolCancelEnabled(): boolean {
  return isHostToolCancelEnabled()
}

/**
 * How many entries `icacls /T /C` reported as failed. Locale-tolerant (en + zh
 * Windows wording); a clean run reports 0 and exits 0, which is exactly the case
 * that used to be mistaken for success.
 */
export function icaclsFailedCount(output: string): number {
  const m =
    /Failed processing\s+([0-9]+)/i.exec(output) ?? /处理\s*([0-9]+)\s*个文件时失败/.exec(output)
  return m ? Number(m[1]) : 0
}

/**
 * Does this `icacls <dir>` read-back prove the Low mandatory label is in effect?
 *
 * The label can arrive by INHERITANCE from a parent that was labelled once (e.g. the
 * data root), in which case re-labelling the child fails with `Access is denied` (WRITE_OWNER
 * is only on the owner) while the child is ALREADY Low-labelled and the Low-integrity worker
 * can write there. Judging usability by "did my icacls succeed" therefore reported a working
 * sandbox as broken. Judge by the effective label instead.
 *
 * Locale-independent: matching the TRANSLATED label text only ever covered the two languages
 * we happened to test. `icacls` localises the label name, so on de/ja/zh-Hant/fr read-back
 * returned 'other' for a correctly-labelled directory — and because that read is what decides
 * the inherited and self-heal paths, every one of those systems reported
 * E_SANDBOX_UNAVAILABLE (checked in the probe: de/ja/zh-Hant/fr all false, en/zh-Hans true).
 *
 * The mandatory label prints the integrity SID `S-1-16-4096` (Low) in EVERY language, so the
 * SID is what we look for. The human-readable forms stay as a fallback for output captured
 * from older builds or partially-mangled encodings.
 */
export function hasLowMandatoryLabel(icaclsOutput: string): boolean {
  return (
    // canonical: the Low integrity SID, identical in every display language
    /S-1-16-4096(?![0-9])/i.test(icaclsOutput) ||
    // fallbacks: the English and Simplified-Chinese label words (older captures)
    /Mandatory Label\\+Low Mandatory Level/i.test(icaclsOutput) ||
    /(?:强制标签|完整性标签|强制標籤)[^\r\n]*低(?:强制|完整性|強制)/.test(icaclsOutput)
  )
}

/**
 * Read the effective mandatory label of `dir` (never applies one).
 * `unknown` = icacls itself failed; the caller must treat that as not usable.
 *
 * Why this does not match the label TEXT: `icacls` prints the integrity level in the
 * Windows display language (`Low Mandatory Level` / `低强制级别` / `Niedrige …` / …) and
 * never prints the `S-1-16-…` SID. Matching bytes therefore only ever worked for the two
 * languages we happened to test: measured on the ARM box, de/ja/zh-Hant/fr read-back all
 * returned 'other' for a correctly Low-labelled directory, and because this read is what
 * decides the inherited and self-heal paths, those systems reported E_SANDBOX_UNAVAILABLE
 * and stopped the turn.
 *
 * `icacls /setintegritylevel (OI)(CI)L` followed by a read is language-independent in a way
 * the text is not: the label LINE is the only entry carrying `(NW)` (mandatory-label ACEs are
 * the only ones with no-inherit-write), and a directory that is Low no longer changes when we
 * ask for Low again. So `low` is proven by (a) a label line exists, and (b) re-applying Low
 * leaves the ACL (`normalizeAcl`) identical — a Medium/High directory would change on that write.
 *
 * The write stays: an explicit Medium label and an explicit Low label print the SAME `(NW)` ace
 * and neither carries the `S-1-16-…` SID, so there is no read-only way to tell them apart. The
 * write is idempotent on an already-Low dir, which is what makes it a safe probe.
 */
export function readLowIntegrityLabel(dir: string): Promise<'low' | 'other' | 'unknown'> {
  return new Promise((resolve) => {
    execFile('icacls', [dir], { windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        resolve('unknown')
        return
      }
      const before = String(stdout ?? '') + String(stderr ?? '')
      if (!hasAnyMandatoryLabelLine(before)) {
        resolve('other')
        return
      }
      // Idempotence check: ask for Low again and compare the ACL. A directory already at Low
      // is unchanged; anything else (Medium/High/System) is rewritten and no longer matches.
      execFile(
        'icacls',
        [dir, '/setintegritylevel', '(OI)(CI)L'],
        { windowsHide: true },
        (_e2, out2, err2) => {
          execFile('icacls', [dir], { windowsHide: true }, (_e3, out3, err3) => {
            const after = String(out3 ?? '') + String(err3 ?? '')
            resolve(classifyIntegrityRead(before, after))
          })
        },
      )
    })
  })
}

/**
 * Does this output contain a mandatory-label line at all, in ANY display language?
 *
 * Language-independent shape: the label entry is the only `name\name:perms` entry whose ACL
 * text ends in `(NW)` (mandatory labels carry no-inherit-write and nothing else does).
 */
export function hasAnyMandatoryLabelLine(icaclsOutput: string): boolean {
  return /^[^\r\n]*\\[^\r\n]*:\([^)\r\n]*\)[^\r\n]*\(NW\)/m.test(icaclsOutput)
}

/**
 * Compare ACLs ignoring whitespace/line-wrap differences and the ACE marker flags that do not
 * change any effective right.
 *
 * An INHERITED ace is printed with extra markers — `(I)` inherited, `(IO)` inherit-only,
 * `(ID)` inherited-no-propagate — and re-applying the label turns
 * `Low Mandatory Level:(I)(OI)(CI)(NW)` into `Low Mandatory Level:(OI)(CI)(NW)`. Comparing the
 * raw text therefore said "differs" for a directory that was already Low, so the inherited fast
 * path (`sandbox.lowIl.inherited`) could never fire and every such dir paid the WRITE_OWNER
 * self-heal churn instead (measured on win-arm64 Win11 ARM64 + win-x64 Win11 x64: child after
 * re-apply `SAME=false`). Flag ORDER inside one run is cosmetic for the same reason.
 */
export function normalizeAcl(icaclsOutput: string): string {
  return icaclsOutput
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/\s+/g, ' '))
    .filter((l) => l.length > 0 && !/^Successfully processed|^Failed processing/i.test(l))
    .map((l) =>
      l.replace(/(?:\([A-Z]+\))+/g, (run) =>
        [...new Set(run.match(/[A-Z]+/g) ?? [])]
          .filter((f) => f !== 'I' && f !== 'IO' && f !== 'ID')
          .sort()
          .map((f) => `(${f})`)
          .join(''),
      ),
    )
    .join('\n')
}

/**
 * The whole verdict of `readLowIntegrityLabel`, as a pure function so it can be proven without a
 * Windows box: no mandatory-label line at all (a default Medium directory prints none) is never
 * `low` — that negative control is the entire safety of proving Low by re-applying it.
 */
export function classifyIntegrityRead(before: string, after: string): 'low' | 'other' {
  if (!hasAnyMandatoryLabelLine(before)) return 'other'
  return normalizeAcl(before) === normalizeAcl(after) ? 'low' : 'other'
}

/**
 * The SID out of a `whoami /user /fo csv /nh` line — `"domain\user","S-1-5-…"` — or null.
 *
 * Kept as a separate parser so the shape is testable without a Windows box. The SID pattern is
 * enforced because this value is pasted into `icacls *<value>`: measured on the ARM box, a target
 * icacls cannot resolve (`WORKGROUP\<user>`) answers `No mapping between account names and
 * security IDs was done. ... Failed processing 1 files` (RC=1332) and the label is never written,
 * so any non-SID string here is a silently-failing heal rather than a loud error.
 */
export function parseWhoamiSid(output: string): string | null {
  const line = output
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0)
  if (!line) return null
  const fields = line.match(/"[^"]*"|[^,]+/g)
  if (!fields || fields.length < 2) return null
  const sid = (fields[1] ?? '').trim().replace(/^"/, '').replace(/"$/, '')
  return /^S-1-5-[0-9-]+$/.test(sid) ? sid : null
}

/**
 * SID of the one principal the label self-heal may grant `WRITE_OWNER` to: the CURRENT
 * account, never a group — read from the token (`whoami /user`), never from the environment.
 *
 * Measured on the ARM box: `%USERDOMAIN%` names a principal that need not exist. In a shell
 * started by ssh it reads `WORKGROUP` while `whoami` prints the real account, so the grant
 * target became `WORKGROUP\<user>` and icacls answered `No mapping between account names and
 * security IDs was done. ... Failed processing 1 files` (RC=1332) — the self-heal never ran.
 * Under a desktop launch the same `%USERDOMAIN%` happened to be right, which is exactly why the
 * environment cannot be the source of truth: `DOMAIN\user` still has to be translated to a SID
 * by the local LSA, and on a workgroup machine, a renamed account or a localized builtin that
 * translation is the step that fails. `icacls` accepts the explicit-SID form `*<SID>`, which
 * skips name translation entirely, so the SID is taken from the token and used verbatim.
 *
 * Returns null when whoami is missing or prints an unexpected shape. There is deliberately NO
 * fallback to `%USERDOMAIN%`/`%USERNAME%`: a guessed principal reproduces the measured 1332, and
 * a silently-wrong grant target is worse than "no self-heal" — the caller then reports the root
 * missing (E_SANDBOX_UNAVAILABLE) instead of pretending to have healed it.
 *
 * `Everyone` / `BUILTIN\Administrators` are never granted: they would widen the ACL for
 * principals the user is not, and would outlive the run if the removal ever failed.
 */
export function currentAccountSid(): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile('whoami', ['/user', '/fo', 'csv', '/nh'], { windowsHide: true }, (err, stdout) => {
        if (err) {
          // whoami absent / refused: no account means no self-heal, never a guessed target.
          resolve(null)
          return
        }
        resolve(parseWhoamiSid(String(stdout ?? '')))
      })
    } catch {
      resolve(null)
    }
  })
}

/**
 * Success oracle for an icacls MUTATION — deliberately not the exit code.
 *
 * Measured on the ARM box: `icacls <dir> /T /C /setintegritylevel (OI)(CI)L` on a dir the
 * token has no WRITE_OWNER for prints `Access is denied` + `Failed processing 1 files` and
 * still exits 0, so exit-code success is a lie that would report an unlabelled root as
 * healed. The tool's own report is the oracle: zero failures AND empty stderr.
 * `couldNotLaunch` is only "icacls never ran" (ENOENT/EACCES on the binary, where there is
 * no report at all to parse). It is NOT the exit status: a non-zero exit that still
 * printed a clean report must not be turned into a failure here, or a successful heal
 * would be reported missing — the exact false "sandbox cannot run" this change removes.
 */
export function icaclsMutationOk(stdout: string, stderr: string, couldNotLaunch: boolean): boolean {
  return !couldNotLaunch && icaclsFailedCount(stdout) === 0 && stderr.trim() === ''
}

/**
 * The single runner for every icacls MUTATION (grant / remove). Read-backs go through
 * `readLowIntegrityLabel` instead: a read cannot fail the way a mutation lies.
 */
export function icaclsMutate(args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    try {
      execFile('icacls', args, { windowsHide: true }, (err, stdout, stderr) => {
        const out = String(stdout ?? '')
        const errOut = String(stderr ?? '')
        // Spawn failures carry a STRING code ('ENOENT'); a non-zero exit carries a number.
        // Only the former is "nothing ran", so the exit status never decides success.
        const couldNotLaunch = typeof (err as NodeJS.ErrnoException | null)?.code === 'string'
        resolve({ ok: icaclsMutationOk(out, errOut, couldNotLaunch), stdout: out, stderr: errOut })
      })
    } catch (err) {
      resolve({ ok: false, stdout: '', stderr: err instanceof Error ? err.message : String(err) })
    }
  })
}

/**
 * Verdict of the self-heal: the label is really there AND no grant was left behind.
 *
 * A leftover `(WO)` ACE the self-heal added for itself is permanent extra privilege on the
 * user's own directory, so "the label is Low" alone is not a pass when the removal we
 * issued did not land: report the root missing and keep the grant flags in the diag. The
 * `!grantGranted` arm is what keeps the normal deny-path clean — when the grant itself was
 * rejected there is no ACE to take back, so a no-op removal cannot fail the heal.
 */
export function healedOk(
  readBack: 'low' | 'other' | 'unknown',
  grantGranted: boolean,
  grantRemoved: boolean,
): boolean {
  return readBack === 'low' && (grantRemoved || !grantGranted)
}

/**
 * Step (c) of `ensureLowLabel`: temporarily grant WRITE_OWNER to the current account,
 * apply the label, then take the grant back.
 *
 * Sequence measured end-to-end on the ARM box (all RC=0, label still present afterwards):
 *   icacls <dir> /grant *<SID>:(WO)
 *   icacls <dir> /T /C /setintegritylevel (OI)(CI)L
 *   icacls <dir> /remove:g *<SID>             <- NO `:(WO)` suffix
 * The `*<SID>` form is the fix for the measured `WORKGROUP\<user>` target: it names the
 * principal by SID, so icacls never asks LSA to map a name to a SID (the step that answered
 * `No mapping between account names and security IDs was done` / RC=1332).
 * The removal is attempted on EVERY path, including when the grant or the label failed:
 * a leftover `(WO)` ACE is silent extra privilege in the user's own tree. It also must not
 * carry the `:(WO)` suffix — measured: with it icacls returns 1332 and removes nothing.
 * The verdict is the read-back, not "did my icacls succeed".
 *
 * `account` in the result is the SID (null when the token could not be read), so a diag line
 * distinguishes "no SID available" from "the grant itself was refused".
 */
export async function selfHealLowLabel(
  dr: string,
  dir: string,
  opts: { recursive?: boolean } = {},
): Promise<{
  ok: boolean
  account: string | null
  readBack: 'low' | 'other' | 'unknown'
  grantGranted: boolean
  grantRemoved: boolean
}> {
  const account = await currentAccountSid()
  if (!account) {
    return { ok: false, account, readBack: 'unknown', grantGranted: false, grantRemoved: false }
  }
  const grant = await icaclsMutate([dir, '/grant', `*${account}:(WO)`])
  // Apply unconditionally: this is the same real label write as stage (a) — the grant is what
  // makes it succeed, and skipping the attempt when the grant was refused would only hide
  // whether the root had been labelled in the meantime.
  await applyLowIntegrityLabel(dr, dir, opts)
  // Unconditional removal, on every path: a grant that was rejected, a label that failed and a
  // spawn failure all still come through here, because a `(WO)` ACE left behind is silent extra
  // privilege on the user's own directory.
  const remove = await icaclsMutate([dir, '/remove:g', `*${account}`])
  const readBack = await readLowIntegrityLabel(dir)
  return {
    ok: healedOk(readBack, grant.ok, remove.ok),
    account,
    readBack,
    grantGranted: grant.ok,
    grantRemoved: remove.ok,
  }
}

/**
 * Make `dir` usable by the Low-integrity worker, judged by the EFFECTIVE label.
 *
 * Three stages, in this order:
 *  (a) apply the label; success is the tool's own report (never the exit code);
 *  (b) if applying was denied, read back what the directory actually carries — a child of
 *      an already-labelled parent inherits `(OI)(CI)L`, so a denied re-label on such a
 *      child is NOT a failure (diag `sandbox.lowIl.inherited`);
 *  (c) otherwise self-heal: grant WRITE_OWNER to the current account, apply, remove the
 *      grant, and require the read-back to show Low (diag `sandbox.lowIl.selfHealed`).
 * Only when all three fail is the root unusable (diag `sandbox.lowIl.missing`), and then
 * workerHost stops the run with E_SANDBOX_UNAVAILABLE. There is no in-process fallback:
 * measured on the ARM box, (c) is what a session dir under an admin-owned parent needs —
 * failing the whole turn there was a false "sandbox cannot run".
 */
export async function ensureLowLabel(
  dr: string,
  dir: string,
  opts: { recursive?: boolean } = {},
): Promise<{ dir: string; ok: boolean }> {
  if (await applyLowIntegrityLabel(dr, dir, opts)) return { dir, ok: true }
  const effective = await readLowIntegrityLabel(dir)
  if (effective === 'low') {
    appendDiag(dr, { phase: 'sandbox.lowIl.inherited', path: dir, ok: true })
    return { dir, ok: true }
  }
  const healed = await selfHealLowLabel(dr, dir, opts)
  if (healed.ok) {
    appendDiag(dr, {
      phase: 'sandbox.lowIl.selfHealed',
      path: dir,
      ok: true,
      account: healed.account,
      readBack: healed.readBack,
      grantGranted: healed.grantGranted,
      grantRemoved: healed.grantRemoved,
    })
    return { dir, ok: true }
  }
  appendDiag(dr, {
    phase: 'sandbox.lowIl.missing',
    path: dir,
    readBack: healed.readBack,
    grantGranted: healed.grantGranted,
    grantRemoved: healed.grantRemoved,
    // null = the token could not be read at all (`whoami` missing/odd shape); a string here with
    // grantGranted:false means the SID was known and icacls REFUSED the grant. Without this field
    // both cases read as three identical flags, and the measured 1332 above looked like a denial.
    account: healed.account,
  })
  return { dir, ok: false }
}

/**
 * Apply the Low mandatory label to a directory tree.
 *
 * Success is NOT the icacls exit code: `icacls /C` keeps going after an access
 * error and still exits 0 — on a data root the host token has no WRITE_OWNER /
 * SeRelabelPrivilege for, it prints `Access is denied` and reports
 * `Successfully processed 0 files; Failed processing 2 files`, exit code 0.
 * Trusting that wrote `.lowil.stamp` for unlabelled dirs, so every later spawn
 * skipped the relabel and the Low-integrity worker died on EPERM while pi
 * flushed the transcript (#89). Treat a non-empty stderr or `Failed processing N`
 * (N > 0) as failure so the stamp is never poisoned by a lied-about success.
 */
export function applyLowIntegrityLabel(
  dr: string,
  dir: string,
  opts: { recursive?: boolean } = {},
): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      // Recursive by default (a whole tree). Non-recursive is for roots whose
      // inheritance ((OI)(CI)L) already covers everything created later — the
      // shared sessions root — where a recursive pass over GB-scale user data
      // would be slow and fragile (one locked file fails the pass).
      execFile(
        'icacls',
        [dir, ...(opts.recursive === false ? [] : ['/T']), '/C', '/setintegritylevel', '(OI)(CI)L'],
        { windowsHide: true },
        (err, stdout, stderr) => {
          const out = String(stdout ?? '')
          const errOut = String(stderr ?? '')
          const failedCount = icaclsFailedCount(out + errOut)
          const dirty = errOut.trim().length > 0 || failedCount > 0
          if (err || dirty) {
            appendDiag(dr, {
              phase: 'sandbox.lowIl',
              ok: false,
              path: dir,
              ...(err ? { message: err.message, code: (err as NodeJS.ErrnoException).code } : {}),
              ...(dirty
                ? { failedCount, stderr: errOut.trim().slice(0, 400), stdoutTail: out.trim().slice(-200) }
                : {}),
            })
            resolve(false)
            return
          }
          resolve(true)
        },
      )
    } catch (err) {
      appendDiag(dr, {
        phase: 'sandbox.lowIl',
        ok: false,
        path: dir,
        message: err instanceof Error ? err.message : String(err),
      })
      resolve(false)
    }
  })
}

/**
 * Host side of one bridged desktop tool_call. Shared by the sandboxed
 * worker JSONL loop (workerHost) so the policy — allowlist, ask_user_question HITL,
 * bridge gate, circuit breaker, invocation, vision.capture rewrite,
 * tool_start/tool_end synthesis — exists exactly once.
 */
export function handleHostToolCall(opts: {
  callId: string
  /** api-safe name (mouse_moveTo); converted to registry id via fromApiToolName */
  name: string
  args: unknown
  sessionId: string
  runId: string
  dataRoot: string
  /** HITL ask_user. Default true (parent + e2e worker). Child RPC sets false. */
  allowAskUser?: boolean
  /** true once the run has settled — late replies must be dropped */
  settled: () => boolean
  onEvent: (e: AgentEvent) => void
  reply: (msg: {
    type: 'tool_result'
    callId: string
    ok: boolean
    value?: unknown
    message?: string
  }) => void
}): void {
  const { callId, name, args, sessionId, runId, dataRoot, onEvent, reply } = opts
  // Slice 1A: one identity object, reused by EVERY synthesized start/end below
  // so a row pair can never drift apart. Empty callId → {} (legacy markerless).
  const idField = toolCallIdField(callId)

  // Socket 'data' callbacks lose executeGoal's ALS store — re-enter per call.
  const runBound = <T>(fn: () => Promise<T>): Promise<T> =>
    withAgentSessionId(sessionId, () => withAgentRunId(runId, fn))

  // API-safe names (mouse_moveTo) map to dotted registry ids.
  const registryName = fromApiToolName(name)
  // Slice 2A: host is AUTHORITATIVE for bridged-call categories — one field
  // object reused by every synthesized row below (including the unknown-tool
  // and every error path), so no bridged row can render unclassified.
  // Classified from the RAW bridged name with the registry name as fallback,
  // matching piSession's precedence.
  const catField = traceCategoryField(name, registryName)
  const allowed = new Set(listBridgedToolNames())

  if (!allowed.has(name)) {
    onEvent({
      sessionId,
      runId,
      kind: 'tool_end',
      ts: Date.now(),
      call: { name: registryName, ...idField, ...catField },
      ok: false,
      message: `unknown tool: ${name}`,
    })
    if (!opts.settled()) {
      reply({ type: 'tool_result', callId, ok: false, message: `unknown tool: ${name}` })
    }
    return
  }

  // Host synthesizes tool_start/end with product/registry id
  appendDiag(dataRoot, {
    phase: 'sandbox.hostToolStart',
    sessionId,
    runId,
    tool: registryName,
    callId: callId.slice(0, 8),
  })
  onEvent({
    sessionId,
    runId,
    kind: 'tool_start',
    ts: Date.now(),
    call: { name: registryName, args, ...idField, ...catField },
  })

  // P0.2 circuit breaker: check before invoking.
  const cbCheck = checkCircuit(sessionId, runId, registryName, argsKeyOf(args))
  if (!cbCheck.allowed) {
    if (opts.settled()) return
    onEvent({
      sessionId,
      runId,
      kind: 'tool_end',
      ts: Date.now(),
      call: { name: registryName, ...idField, ...catField },
      ok: false,
      message: cbCheck.message,
    })
    reply({ type: 'tool_result', callId, ok: false, message: cbCheck.message })
    return
  }

  // Register AbortController for cancel semantics (tool execution will check signal)
  const abortController = new AbortController()
  if (isToolCancelEnabled()) {
    trackHostToolController(callId, sessionId, runId, abortController)
  }
  const toolSignal = abortController.signal
  let replied = false
  let pendingResult: { ok: boolean; value?: unknown; message?: string } | null = null
  const safeReply = (r: { ok: boolean; value?: unknown; message?: string }): void => {
    if (replied || opts.settled()) return
    replied = true
    pendingResult = r
    if (r.ok) reply({ type: 'tool_result', callId, ok: true, value: r.value })
    else reply({ type: 'tool_result', callId, ok: false, message: r.message })
  }

  void runBound(async () => {
    try {
      if (toolSignal.aborted) {
        if (opts.settled()) return
        const abortMsg = 'tool cancelled'
        onEvent({
          sessionId,
          runId,
          kind: 'tool_end',
          ts: Date.now(),
          call: { name: registryName, ...idField, ...catField },
          ok: false,
          message: abortMsg,
        })
        safeReply({ ok: false, message: abortMsg })
        return
      }
      // Unknown bridged tools fail closed.
      const gate = evaluateTool(registryName)
      if (gate === 'deny') {
        if (opts.settled()) return
        const denyMsg = FatiaoErrorMessageZh.E_SANDBOX_DENIED_RO
        onEvent({ sessionId, runId, kind: 'tool_end', ts: Date.now(), call: { name: registryName, ...idField, ...catField }, ok: false, message: denyMsg })
        safeReply({ ok: false, message: denyMsg })
        return
      }

      // vision.capture writes under dataRoot; rewrite relative file to the
      // session cwd BEFORE invoke (same contract as piTools.ts).
      if (
        registryName === 'vision.capture' &&
        args &&
        typeof (args as { file?: unknown }).file === 'string'
      ) {
        const args2 = args as { file: string }
        args2.file = resolveSessionCaptureFile(args2.file, sessionId, dataRoot)
      }
      toolSignal.throwIfAborted?.()
      const result = await abortable(
        isPluginInstanceTool(registryName)
          ? invokePluginTool(dataRoot, registryName, args, { id: sessionId, runId, signal: toolSignal })
          : invokeTool(registryName, args, { runId, callId, signal: toolSignal }),
        toolSignal,
      )
      const failMsg = result.ok ? undefined : result.message
      recordResult(sessionId, runId, registryName, result.ok, failMsg, argsKeyOf(args))

      if (opts.settled()) return
      onEvent({
        sessionId,
        runId,
        kind: 'tool_end',
        ts: Date.now(),
        call: { name: registryName, ...idField, ...catField },
        ok: result.ok,
        result: result.ok ? result.value : undefined,
        message: result.ok ? undefined : result.message,
      })

      safeReply(result.ok ? { ok: true, value: result.value } : { ok: false, message: result.message })
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        if (opts.settled()) return
        const abortMsg = 'tool cancelled'
        onEvent({
          sessionId,
          runId,
          kind: 'tool_end',
          ts: Date.now(),
          call: { name: registryName, ...idField, ...catField },
          ok: false,
          message: abortMsg,
        })
        reply({ type: 'tool_result', callId, ok: false, message: abortMsg })
        return
      }
      if ((err as Error)?.message === 'tool cancelled' || toolSignal.aborted) {
        if (opts.settled()) return
        const abortMsg = 'tool cancelled'
        // Avoid double tool_end if already emitted via aborted check above — but safe to emit once
        onEvent({
          sessionId,
          runId,
          kind: 'tool_end',
          ts: Date.now(),
          call: { name: registryName, ...idField, ...catField },
          ok: false,
          message: abortMsg,
        })
        safeReply({ ok: false, message: abortMsg })
        return
      }
      if (opts.settled()) return
      const errMsg = err instanceof Error ? err.message : String(err)
      recordResult(sessionId, runId, registryName, false, errMsg, argsKeyOf(args))
      onEvent({
        sessionId,
        runId,
        kind: 'tool_end',
        ts: Date.now(),
        call: { name: registryName, ...idField, ...catField },
        ok: false,
        message: errMsg,
      })

      safeReply({ ok: false, message: errMsg })
    } finally {
      if (!replied && pendingResult && !opts.settled()) safeReply(pendingResult)
      untrackHostToolController(callId)
    }
  })
}
