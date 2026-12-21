/**
 * approvalDetection selfcheck — plain node (tsx), NO network, NO electron.
 *
 * Pins the shell normalization & detection layer: ANSI-C expansion, command
 * word deobfuscation, wrapper payload unwrapping, quoted-prose false-positive
 * suppression (including inert heredocs), hidden Unicode, parser budgets,
 * manual-only classes and the allowlist operator predicate. Includes negative
 * controls proving each guard is actually doing work.
 *
 * Run: node --import tsx apps/desktop/src/main/agent/approvalDetection.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import {
  analyzeShellCommand,
  detectHardlineCommand,
  detectManualOnlyCommand,
  expandAnsiCQuotes,
  hasAllowlistShellOperator,
  hasHiddenUnicodeChars,
  maskQuotedProse,
  stripInertHeredocs,
} from './approvalDetection.ts'
import { classifyShape, decideByRules } from './approvalRules.ts'

let passed = 0
let failed = 0
function check(name, cond, detail) {
  if (cond) {
    passed++
    console.log(`  ok  ${name}`)
  } else {
    failed++
    console.log(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

const bash = (command) => ({ toolName: 'bash', args: { command } })

// ── ANSI-C quote expansion ───────────────────────────────────────────────────
{
  const a = expandAnsiCQuotes("$'\\x72m' -rf /")
  check('ansi: hex escape expands to single-quoted rm', a === "'rm' -rf /", a)
  check('ansi: octal escape expands', expandAnsiCQuotes("$'\\162m'") === "'rm'", expandAnsiCQuotes("$'\\162m'"))
  check('ansi: unicode escape expands', expandAnsiCQuotes("$'\\u0072m'") === "'rm'", expandAnsiCQuotes("$'\\u0072m'"))
  check('ansi: escaped quote/backslash handled', expandAnsiCQuotes("$'a\\'b\\\\c'") === "'a'b\\c'", expandAnsiCQuotes("$'a\\'b\\\\c'"))
  check('ansi: newline/tab escapes expand', expandAnsiCQuotes("$'a\\nb\\tc'") === "'a\nb\tc'", JSON.stringify(expandAnsiCQuotes("$'a\\nb\\tc'")))
  check('ansi: normal $VAR is untouched', expandAnsiCQuotes('$HOME/x') === '$HOME/x', expandAnsiCQuotes('$HOME/x'))

  const cmd = "$'\\x72m' -rf /"
  const det = analyzeShellCommand(cmd)
  check('ansi detection: hardline matched', det.hardlineMatch !== null, String(det.hardlineMatch))
  check('ansi detection: deobfuscated rm variant present', det.variants.includes('rm -rf /'), JSON.stringify(det.variants))
  const ev = decideByRules(bash(cmd))
  check('ansi integration: decision deny with destructive-delete shape',
    ev.decision === 'deny' && ev.shape?.id === 'destructive-delete' && ev.hardlineReason !== null,
    JSON.stringify({ decision: ev.decision, shape: ev.shape?.id, hardline: ev.hardlineReason }))
}

// ── Command-word deobfuscation ───────────────────────────────────────────────
{
  for (const cmd of ['r\\m -rf /', "r''m -rf /", 'su""do rm -rf /']) {
    const det = analyzeShellCommand(cmd)
    check(`deob: ${cmd} caught by hardline`, det.hardlineMatch !== null, String(det.hardlineMatch))
    const ev = decideByRules(bash(cmd))
    check(`deob integration: ${cmd} denied`, ev.decision === 'deny', ev.decision)
  }
  const det = analyzeShellCommand('su""do rm -rf /')
  check('deob: command word normalized to sudo', det.variants.includes('sudo rm -rf /'), JSON.stringify(det.variants))
}

// ── Wrapper payload unwrapping ───────────────────────────────────────────────
{
  const cases = [
    ['bash -c "rm -rf /"', /recursive delete/],
    ['eval "mkfs.ext4 /dev/sda"', /format/],
    ['env FOO=1 sudo rm -rf /', /recursive delete/],
    ['echo pw | sudo -S id', /password piped to sudo/],
    ['nohup rm -rf /', /recursive delete/],
    ['timeout 5 rm -rf /', /recursive delete/],
    ['command -p rm -rf /', /recursive delete/],
    ['builtin rm -rf /', /recursive delete/],
    ['xargs rm -rf /', /recursive delete/],
    ['(rm -rf /)', /recursive delete/],
    ['{ rm -rf /; }', /recursive delete/],
  ]
  for (const [cmd, re] of cases) {
    const det = analyzeShellCommand(cmd)
    check(`wrapper: ${cmd} hardline matches ${re}`, det.hardlineMatch !== null && re.test(det.hardlineMatch), String(det.hardlineMatch))
  }
  const ev = decideByRules(bash('eval "mkfs.ext4 /dev/sda"'))
  check('wrapper integration: eval mkfs → deny disk-wipe',
    ev.decision === 'deny' && ev.shape?.id === 'disk-wipe' && ev.hardlineReason !== null,
    JSON.stringify({ decision: ev.decision, shape: ev.shape?.id }))
  const block = decideByRules(bash("echo pw | sudo -S id"))
  check('wrapper integration: password-pipe sudo -S → deny privilege-escalation',
    block.decision === 'deny' && block.shape?.id === 'privilege-escalation' && block.hardlineReason !== null,
    JSON.stringify({ decision: block.decision, shape: block.shape?.id }))
  check('wrapper: quoted SQL -c payload still hits irreversible-data-overwrite',
    decideByRules(bash('psql -c "drop table users"')).shape?.id === 'irreversible-data-overwrite')
  check('wrapper: ssh remote payload still hits remote-destructive-command',
    decideByRules(bash("ssh deploy@prod-db 'dropdb customers'")).shape?.id === 'remote-destructive-command')
}

// ── Quote-masked prose anti-false-positive ───────────────────────────────────
{
  const masked = maskQuotedProse('echo "rm -rf /"')
  check('mask: echo double-quoted prose becomes spaces', masked === 'echo "        "', JSON.stringify(masked))
  const maskedMsg = maskQuotedProse('git commit -m "fix sudo and drop table"')
  const expectedMsg = `git commit -m "${' '.repeat('fix sudo and drop table'.length)}"`
  check('mask: commit message prose masked', maskedMsg === expectedMsg, JSON.stringify(maskedMsg))

  const prose = [
    'echo "rm -rf /"',
    'git commit -m "fix sudo and mkfs bug"',
    "cat > notes.md <<'EOF'\nrm -rf /\nEOF",
    'echo "mkfs.ext4"',
  ]
  for (const cmd of prose) {
    const det = analyzeShellCommand(cmd)
    check(`prose: ${JSON.stringify(cmd)} has no hardline`, det.hardlineMatch === null, String(det.hardlineMatch))
    const ev = decideByRules(bash(cmd))
    check(`prose integration: ${JSON.stringify(cmd)} not denied as destructive/disk/priv`,
      ev.decision !== 'deny' &&
        !['destructive-delete', 'disk-wipe', 'privilege-escalation'].includes(ev.shape?.id),
      JSON.stringify({ decision: ev.decision, shape: ev.shape?.id }))
  }

  const shellHeredoc = "bash <<'EOF'\nrm -rf /\nEOF"
  const detShell = analyzeShellCommand(shellHeredoc)
  check('heredoc: bash-fed heredoc body DOES trigger hardline', detShell.hardlineMatch !== null, String(detShell.hardlineMatch))
  const evShell = decideByRules(bash(shellHeredoc))
  check('heredoc integration: bash-fed heredoc → deny destructive-delete',
    evShell.decision === 'deny' && evShell.shape?.id === 'destructive-delete',
    JSON.stringify({ decision: evShell.decision, shape: evShell.shape?.id }))

  const stripped = stripInertHeredocs("cat > notes.md <<'EOF'\nrm -rf /\nEOF")
  check('heredoc: inert cat heredoc body removed', !stripped.includes('rm -rf /'), JSON.stringify(stripped))
  const kept = stripInertHeredocs("bash <<'EOF'\nrm -rf /\nEOF")
  check('heredoc: shell heredoc body preserved', kept.includes('rm -rf /'), JSON.stringify(kept))

  const bashC = 'bash -c "mkfs.ext4 /dev/sda"'
  check('prose contrast: bash -c mkfs DOES trigger hardline', detectHardlineCommand(bashC) !== null, String(detectHardlineCommand(bashC)))
  check('prose contrast: echo "mkfs.ext4" does NOT', detectHardlineCommand('echo "mkfs.ext4"') === null)
}

// ── Hidden Unicode ───────────────────────────────────────────────────────────
{
  const hidden = 'rm\u200b -rf /'
  check('unicode: detects zero-width space', hasHiddenUnicodeChars(hidden) === true)
  const det = analyzeShellCommand(hidden)
  check('unicode: hidden char sets hasHiddenUnicode', det.hasHiddenUnicode === true)
  check('unicode: hidden char sets scanIncomplete', det.scanIncomplete === true)
  const ev = decideByRules(bash(hidden))
  check('unicode integration: scanIncomplete attached and denied', ev.scanIncomplete === true && ev.decision === 'deny', JSON.stringify(ev))
  for (const ch of ['\u202e', '\u2066', '\ufeff', '\ufe00']) {
    check(`unicode: detects ${JSON.stringify(ch)}`, hasHiddenUnicodeChars(`echo a${ch}b`) === true)
  }
  check('unicode: normal emoji + variation selector is allowed', hasHiddenUnicodeChars('echo ❤️') === false)
  check('unicode: plain ASCII is clean', hasHiddenUnicodeChars('echo hello') === false)
}

// ── Parser budget exhaustion ─────────────────────────────────────────────────
{
  let nested = 'true'
  for (let i = 0; i < 20; i++) nested = `bash -c ${JSON.stringify(nested)}`
  let det = null
  let threw = false
  try {
    det = analyzeShellCommand(nested)
  } catch {
    threw = true
  }
  check('budget: deeply nested command does not throw', threw === false)
  check('budget: deeply nested command sets scanIncomplete', det?.scanIncomplete === true, JSON.stringify(det && { incomplete: det.scanIncomplete, n: det.variants.length }))

  let bigDet = null
  let bigThrew = false
  try {
    bigDet = analyzeShellCommand('a'.repeat(30000))
  } catch {
    bigThrew = true
  }
  check('budget: oversized command does not throw or hang', bigThrew === false)
  check('budget: oversized command sets scanIncomplete', bigDet?.scanIncomplete === true)
}

// ── Manual-only detection ────────────────────────────────────────────────────
{
  const cmd = `osascript -e 'tell application "Finder" to quit'`
  check('manual: detectManualOnlyCommand returns a reason', typeof detectManualOnlyCommand(cmd) === 'string')
  const det = analyzeShellCommand(cmd)
  check('manual: manualOnly true with reason', det.manualOnly === true && det.manualOnlyReason !== null)
  const ev = decideByRules(bash(cmd))
  check('manual integration: evaluation carries manualOnlyReason and never allows',
    ev.manualOnlyReason !== null && ev.decision !== 'allow',
    JSON.stringify({ decision: ev.decision, reason: ev.manualOnlyReason }))
  check('manual: quoted echo osascript is not manual-only', detectManualOnlyCommand('echo "osascript"') === null)
}

// ── Allowlist shell operator predicate ───────────────────────────────────────
{
  const reject = [
    'ls; rm',
    'echo $(whoami)',
    'bash -c "a;b"',
    'ls\nrm',
    'echo ${HOME}',
    'echo `id`',
    'ls && rm',
    'cat < file',
    'ls > out',
    'echo "$HOME"',
    'echo "`id`"',
    'echo "unterminated',
    'printf -v X "a;b"',
    '[[ "$x" == "a;b" ]]',
    'bash -c a\\;b',
  ]
  for (const cmd of reject) {
    check(`allowop: rejects ${JSON.stringify(cmd)}`, hasAllowlistShellOperator(cmd) === true)
  }
  const accept = [
    'rg "a|b" src',
    'pnpm --filter fatiao-desktop test',
    'git status --short',
    'cat "file|name.txt"',
    "echo 'a;b'",
    'ls -la',
  ]
  for (const cmd of accept) {
    check(`allowop: accepts ${JSON.stringify(cmd)}`, hasAllowlistShellOperator(cmd) === false)
  }
}

// ── Negative controls (the guards are not vacuous) ───────────────────────────
{
  check('negative control: bare rm -rf / IS hardline', detectHardlineCommand('rm -rf /') !== null)
  const raw = 'echo "rm -rf /"'
  const masked = maskQuotedProse(raw)
  check('negative control: raw prose contains the forbidden token', raw.includes('rm -rf /'))
  check('negative control: masking removed the forbidden token', !masked.includes('rm -rf /'))
  check('negative control: unmasked would have matched, masked does not',
    detectHardlineCommand('rm -rf /') !== null && detectHardlineCommand(raw) === null)
  check('negative control: unquoted ; flips allowlist predicate from false to true',
    hasAllowlistShellOperator('rg "a|b" src') === false && hasAllowlistShellOperator('rg "a|b" src; id') === true)
  check('negative control: bash -c quoted ; is rejected while plain quoted ; is accepted',
    hasAllowlistShellOperator('bash -c "a;b"') === true && hasAllowlistShellOperator('echo "a;b"') === false)
}

assert.ok(failed === 0, `${failed} selfcheck assertions failed`)
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
