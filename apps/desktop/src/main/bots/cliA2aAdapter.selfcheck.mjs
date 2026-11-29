#!/usr/bin/env node
/**
 * bots/cliA2aAdapter selfcheck — run:
 *   node --import tsx apps/desktop/src/main/bots/cliA2aAdapter.selfcheck.mjs
 *
 * WHY (issue #256): an external CLI is a subprocess that can (a) be handed a
 * permission bypass we must never pass, (b) stream a session id we must carry
 * across turns, or (c) leave orphan grandchildren on cancel. Every assertion
 * below drives the REAL `runCliTurn` / `probeCliDriver` against fake CLI scripts
 * on disk — no network, no model calls — so the driver cannot be "proved" by a
 * stub that re-implements it.
 *
 * Negative controls (mutations to run by hand from a copy):
 *   · add `--dangerously-skip-permissions` to the claude args → "no unsafe bypass
 *     flag in any argv" goes RED;
 *   · drop `if (req.sessionHandle) args.push('--resume', …)` → "resume turn passes
 *     --resume" RED;
 *   · replace `killProcessTree` with `child.kill()` → "grandchild is dead after
 *     cancelCliTurn" RED (the fake parent ignores SIGTERM on purpose);
 *   · return `{…}` instead of resolving on 'close' with the accumulated deltas →
 *     "custom plain text is the reply" RED;
 *   · re-add a second bare `JSON.parse(status.stdout.trim() || '{}')` → "prose
 *     `claude auth status` does not throw or fail the probe" RED;
 *   · route an absolute `customCommand` through `where`/`which` again → "absolute
 *     customCommand resolves via existsSync with no where/which on PATH" RED.
 */
import assert from 'node:assert/strict'
import { spawn as nodeSpawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const adapter = await import('./cliA2aAdapter.ts')

let passed = 0
let failed = 0
const failures = []

function check(name, fn) {
  try {
    const out = fn()
    if (out && typeof out.then === 'function') throw new Error('async assertion must use checkAsync')
    passed++
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed++
    failures.push(name)
    console.log(`  FAIL ${name}\n       ${error instanceof Error ? error.message : error}`)
  }
}

async function checkAsync(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed++
    failures.push(name)
    console.log(`  FAIL ${name}\n       ${error instanceof Error ? error.message : error}`)
  }
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-clia2a-'))
const scriptPath = join(root, 'fake-cli.mjs')

writeFileSync(
  scriptPath,
  `#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const argv = process.argv.slice(2)
if (argv.includes('--version')) {
  console.log('fake-cli 1.2.3')
  process.exit(0)
}

const promptIndex = argv.indexOf('-p')
const prompt = promptIndex >= 0 ? argv[promptIndex + 1] ?? '' : ''
const driver = process.env.FATIAO_FAKE_DRIVER ?? 'custom'
const out = (value) => process.stdout.write(JSON.stringify(value) + '\\n')

if (prompt.startsWith('cancel')) {
  process.on('SIGTERM', () => {})
  const grandchild = spawn(process.execPath, [
    '-e',
    'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'
  ], { stdio: 'ignore' })
  writeFileSync(join(process.cwd(), 'gc-' + process.pid + '.pid'), String(grandchild.pid))
  out({ type: 'system', subtype: 'init', session_id: 'sess-cancel' })
  setInterval(() => {}, 1000)
} else if (prompt === 'plain') {
  process.stdout.write('hello\\n')
  process.stdout.write(' world\\n')
} else if (driver === 'codex') {
  out({ type: 'thread.started', thread_id: 'thread-7' })
  out({ type: 'item.started', item: { type: 'command_execution', command: 'ls -la' } })
  out({ type: 'item.completed', item: { type: 'agent_message', text: 'codex says hi' } })
} else if (driver === 'pi') {
  out({ type: 'session', sessionId: 'pi-sess-9' })
  out({ type: 'tool_execution_start', toolName: 'read_file' })
  out({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'pi ' } })
  out({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'answers' } })
  out({ type: 'agent_end', messages: [{ role: 'assistant', content: [{ type: 'text', text: 'pi answers' }] }] })
} else {
  out({ type: 'system', subtype: 'init', session_id: 'sess-abc' })
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'Hello ' }] } })
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }] } })
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'world' }] } })
  out({ type: 'result', result: 'Hello world', session_id: 'sess-abc' })
}
`
)

if (process.platform !== 'win32') chmodSync(scriptPath, 0o755)

// ── regression fixtures #259 ─────────────────────────────────────────────────
// `claude auth status` on older builds prints PROSE, not JSON. The probe must
// read that as `unknown` and continue, never reject. A fake `claude` on PATH is
// the only way to drive the REAL `probeCliDriver('claude-code')` path.
const claudeScript = join(root, 'fake-claude.mjs')
writeFileSync(
  claudeScript,
  `#!/usr/bin/env node
const argv = process.argv.slice(2)
if (argv.includes('--version')) {
  console.log('fake-claude 9.9.9')
  process.exit(0)
}
if (argv[0] === 'auth' && argv[1] === 'status') {
  console.log('You are not logged in. Run claude auth login to authenticate.')
  process.exit(0)
}
process.exit(0)
`
)
const claudeBin = join(root, 'claude-bin')
mkdirSync(claudeBin, { recursive: true })
const claudeLauncher = join(claudeBin, process.platform === 'win32' ? 'claude.cmd' : 'claude')
writeFileSync(
  claudeLauncher,
  process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "${claudeScript}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${claudeScript}" "$@"\n`
)
if (process.platform !== 'win32') chmodSync(claudeLauncher, 0o755)

// An absolute customCommand that runs with a PATH containing neither `where`
// nor `which`: POSIX uses /bin/sh + an absolute node, Windows a .cmd shim.
const absoluteCli = join(root, process.platform === 'win32' ? 'absolute-cli.cmd' : 'absolute-cli')
writeFileSync(
  absoluteCli,
  process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`
)
if (process.platform !== 'win32') chmodSync(absoluteCli, 0o755)

/** Records argv, then runs the fake CLI through the real `spawn`. */
function recordingSpawn(sink) {
  return (command, args, options) => {
    sink.push({ command, args })
    return nodeSpawn(process.execPath, [scriptPath, ...args], options)
  }
}

const MODES = ['readonly', 'edit']

function argvOf(req) {
  const built = adapter.buildCliCommandArgs(req)
  return [built.command, ...built.args].join(' ')
}

async function main() {
  // ── (a) Agent Card ────────────────────────────────────────────────────────
  check('card is a2a/1.0 with workdir + permissionMode', () => {
    const card = adapter.buildCliAgentCard({
      id: 'bot-cli',
      name: 'CLI bot',
      driver: 'claude-code',
      workdir: '/tmp/work',
      permissionMode: 'readonly'
    })
    assert.equal(card.id, 'bot-cli')
    assert.equal(card.name, 'CLI bot')
    assert.equal(card.driver, 'claude-code')
    assert.equal(card.protocol, 'a2a/1.0')
    assert.equal(card.workdir, '/tmp/work')
    assert.equal(card.permissionMode, 'readonly')
    assert.deepEqual(card.capabilities, { streaming: true, sessionResume: true, cancel: true })
    assert.equal('worktreePath' in card, false)
    assert.equal('branch' in card, false)
  })

  check('card keeps worktreePath + branch when set, normalizes permissionMode', () => {
    const card = adapter.buildCliAgentCard({
      id: 'bot-wt',
      name: 'WT',
      driver: 'custom',
      workdir: '/tmp/work',
      worktreePath: '/tmp/work/.wt',
      branch: 'feat/256',
      permissionMode: /** @type {any} */ ('nonsense')
    })
    assert.equal(card.worktreePath, '/tmp/work/.wt')
    assert.equal(card.branch, 'feat/256')
    assert.equal(card.permissionMode, 'readonly')
  })

  // ── (b) argv ──────────────────────────────────────────────────────────────
  check('claude-code argv is stream-json and verbose', () => {
    const built = adapter.buildCliCommandArgs({
      driver: 'claude-code',
      prompt: 'hi',
      permissionMode: 'readonly'
    })
    assert.equal(built.command, 'claude')
    assert.deepEqual(built.args, [
      '-p',
      'hi',
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      'plan'
    ])
  })

  check('claude-code resume + model + edit mode', () => {
    const built = adapter.buildCliCommandArgs({
      driver: 'claude-code',
      prompt: 'again',
      permissionMode: 'edit',
      sessionHandle: 'sess-abc',
      modelOverride: 'sonnet'
    })
    assert.deepEqual(built.args.slice(0, 2), ['-p', 'again'])
    assert.deepEqual(
      built.args.slice(built.args.indexOf('--resume'), built.args.indexOf('--resume') + 2),
      ['--resume', 'sess-abc']
    )
    assert.deepEqual(
      built.args.slice(built.args.indexOf('--model'), built.args.indexOf('--model') + 2),
      ['--model', 'sonnet']
    )
    assert.deepEqual(built.args.slice(-2), ['--permission-mode', 'acceptEdits'])
  })

  check('codex argv: exec --json, sandbox readonly vs edit', () => {
    const fresh = adapter.buildCliCommandArgs({
      driver: 'codex',
      prompt: 'do it',
      permissionMode: 'readonly'
    })
    assert.equal(fresh.command, 'codex')
    assert.deepEqual(fresh.args, ['exec', 'do it', '--json', '--sandbox', 'read-only'])

    const edit = adapter.buildCliCommandArgs({
      driver: 'codex',
      prompt: 'do it',
      permissionMode: 'edit'
    })
    assert.deepEqual(edit.args, ['exec', 'do it', '--json', '--sandbox', 'workspace-write'])
  })

  check('codex resume argv: exec resume <handle> <prompt> --json', () => {
    const built = adapter.buildCliCommandArgs({
      driver: 'codex',
      prompt: 'again',
      permissionMode: 'readonly',
      sessionHandle: 'thread-7',
      modelOverride: 'gpt-5-codex'
    })
    assert.deepEqual(built.args.slice(0, 5), ['exec', 'resume', 'thread-7', 'again', '--json'])
    assert.deepEqual(built.args.slice(-2), ['-m', 'gpt-5-codex'])
  })

  check('pi argv: json mode, --session on resume', () => {
    const fresh = adapter.buildCliCommandArgs({
      driver: 'pi',
      prompt: 'hello',
      permissionMode: 'readonly'
    })
    assert.equal(fresh.command, 'pi')
    assert.deepEqual(fresh.args, ['-p', 'hello', '--mode', 'json'])

    const resumed = adapter.buildCliCommandArgs({
      driver: 'pi',
      prompt: 'hello',
      permissionMode: 'edit',
      sessionHandle: 'pi-sess-9',
      modelOverride: 'pi-1'
    })
    assert.deepEqual(resumed.args, [
      '-p',
      'hello',
      '--mode',
      'json',
      '--session',
      'pi-sess-9',
      '--model',
      'pi-1'
    ])
  })

  check('custom argv uses customCommand and throws without one', () => {
    const built = adapter.buildCliCommandArgs({
      driver: 'custom',
      prompt: 'hey',
      permissionMode: 'readonly',
      customCommand: '/opt/my-cli',
      sessionHandle: 'cs-1'
    })
    assert.equal(built.command, '/opt/my-cli')
    assert.deepEqual(built.args, ['-p', 'hey', '--session', 'cs-1'])
    assert.throws(
      () => adapter.buildCliCommandArgs({ driver: 'custom', prompt: 'x', permissionMode: 'readonly' }),
      /customCommand/
    )
  })

  check('no unsafe bypass flag in any argv', () => {
    for (const driver of ['claude-code', 'codex', 'pi', 'custom']) {
      for (const permissionMode of MODES) {
        for (const sessionHandle of [undefined, 'h-1']) {
          const text = argvOf({
            driver,
            prompt: 'p',
            permissionMode,
            sessionHandle,
            modelOverride: 'm',
            customCommand: '/opt/my-cli'
          })
          assert.equal(adapter.UNSAFE_FLAG.test(text), false, `unsafe flag for ${driver}/${permissionMode}: ${text}`)
          assert.equal(text.includes('dangerously'), false)
        }
      }
    }
  })

  // ── (c) JSONL parsing ─────────────────────────────────────────────────────
  check('claude-code JSONL: session, tool progress, delta, final reply', () => {
    const sys = adapter.parseCliJsonLine(
      'claude-code',
      '{"type":"system","subtype":"init","session_id":"sess-abc"}'
    )
    assert.equal(sys.sessionHandle, 'sess-abc')

    const tool = adapter.parseCliJsonLine(
      'claude-code',
      '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash"}]}}'
    )
    assert.equal(tool.progress.kind, 'tool')
    assert.equal(tool.progress.summary, 'Bash')
    assert.equal(typeof tool.progress.timestamp, 'number')

    const text = adapter.parseCliJsonLine(
      'claude-code',
      '{"type":"assistant","message":{"content":[{"type":"text","text":"Hello "}]}}'
    )
    assert.equal(text.textDelta, 'Hello ')

    const result = adapter.parseCliJsonLine(
      'claude-code',
      '{"type":"result","result":"Hello world","session_id":"sess-abc"}'
    )
    assert.equal(result.finalReply, 'Hello world')
    assert.equal(result.sessionHandle, 'sess-abc')
  })

  check('codex JSONL: thread_id, command progress, agent_message reply', () => {
    const started = adapter.parseCliJsonLine('codex', '{"type":"thread.started","thread_id":"thread-7"}')
    assert.equal(started.sessionHandle, 'thread-7')

    const command = adapter.parseCliJsonLine(
      'codex',
      '{"type":"item.started","item":{"type":"command_execution","command":"ls -la"}}'
    )
    assert.equal(command.progress.kind, 'tool')
    assert.equal(command.progress.summary, 'ls -la')

    const reply = adapter.parseCliJsonLine(
      'codex',
      '{"type":"item.completed","item":{"type":"agent_message","text":"codex says hi"}}'
    )
    assert.equal(reply.finalReply, 'codex says hi')
  })

  check('pi JSONL: sessionId, tool start, text deltas, agent_end reply', () => {
    const session = adapter.parseCliJsonLine('pi', '{"type":"session","sessionId":"pi-sess-9"}')
    assert.equal(session.sessionHandle, 'pi-sess-9')

    const tool = adapter.parseCliJsonLine(
      'pi',
      '{"type":"tool_execution_start","toolName":"read_file"}'
    )
    assert.equal(tool.progress.kind, 'tool')
    assert.equal(tool.progress.summary, 'read_file')

    const delta = adapter.parseCliJsonLine(
      'pi',
      '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"pi "}}'
    )
    assert.equal(delta.textDelta, 'pi ')

    const end = adapter.parseCliJsonLine(
      'pi',
      '{"type":"agent_end","messages":[{"role":"assistant","content":[{"type":"text","text":"pi answers"}]}]}'
    )
    assert.equal(end.finalReply, 'pi answers')
  })

  check('parser is tolerant: blank, garbage, plain text, unknown shape', () => {
    assert.deepEqual(adapter.parseCliJsonLine('claude-code', '   '), {})
    assert.deepEqual(adapter.parseCliJsonLine('claude-code', 'null'), {})
    assert.deepEqual(adapter.parseCliJsonLine('codex', '[]'), {})
    assert.equal(adapter.parseCliJsonLine('custom', 'plain text').textDelta, 'plain text')
    assert.equal(adapter.parseCliJsonLine('pi', 'not json').progress.kind, 'status')
    assert.equal(adapter.parseCliJsonLine('pi', 'not json').textDelta, undefined)
    assert.deepEqual(adapter.parseCliJsonLine('pi', '{"type":"whatever"}'), {})
  })

  // ── (d) runCliTurn streaming / resume ─────────────────────────────────────
  await checkAsync('runCliTurn streams progress, captures reply + sessionHandle', async () => {
    process.env.FATIAO_FAKE_DRIVER = 'claude'
    const events = []
    const result = await adapter.runCliTurn({
      participantId: 'p-stream',
      driver: 'claude-code',
      prompt: 'hello',
      workdir: root,
      permissionMode: 'readonly',
      onProgress: (event) => events.push(event),
      spawnFn: recordingSpawn([])
    })
    assert.equal(result.ok, true)
    assert.equal(result.reply, 'Hello world')
    assert.equal(result.sessionHandle, 'sess-abc')
    assert.equal(events.length > 0, true)
    assert.equal(events.some((event) => event.kind === 'tool'), true)
    assert.deepEqual(
      result.progress.map((event) => event.kind).includes('tool'),
      true
    )
    assert.equal(result.progress.length, events.length)
  })

  await checkAsync('resume turn passes --resume <handle> on the argv', async () => {
    process.env.FATIAO_FAKE_DRIVER = 'claude'
    const sink = []
    const first = await adapter.runCliTurn({
      participantId: 'p-resume-1',
      driver: 'claude-code',
      prompt: 'hello',
      workdir: root,
      permissionMode: 'readonly',
      spawnFn: recordingSpawn(sink)
    })
    assert.equal(first.ok, true)
    const handle = first.sessionHandle
    assert.equal(handle, 'sess-abc')

    const second = await adapter.runCliTurn({
      participantId: 'p-resume-2',
      driver: 'claude-code',
      prompt: 'again',
      workdir: root,
      permissionMode: 'readonly',
      sessionHandle: handle,
      spawnFn: recordingSpawn(sink)
    })
    assert.equal(second.ok, true)
    assert.equal(second.reply, 'Hello world')
    assert.equal(second.sessionHandle, 'sess-abc')
    assert.equal(sink.length, 2)
    assert.equal(sink[0].args.includes('--resume'), false)
    const resumeAt = sink[1].args.indexOf('--resume')
    assert.equal(resumeAt >= 0, true)
    assert.equal(sink[1].args[resumeAt + 1], handle)
  })

  await checkAsync('codex + pi turns parse their own JSONL shapes', async () => {
    process.env.FATIAO_FAKE_DRIVER = 'codex'
    const codex = await adapter.runCliTurn({
      participantId: 'p-codex',
      driver: 'codex',
      prompt: 'hi',
      workdir: root,
      permissionMode: 'readonly',
      spawnFn: recordingSpawn([])
    })
    assert.equal(codex.ok, true)
    assert.equal(codex.reply, 'codex says hi')
    assert.equal(codex.sessionHandle, 'thread-7')
    assert.equal(codex.progress.some((event) => event.kind === 'tool'), true)

    process.env.FATIAO_FAKE_DRIVER = 'pi'
    const pi = await adapter.runCliTurn({
      participantId: 'p-pi',
      driver: 'pi',
      prompt: 'hi',
      workdir: root,
      permissionMode: 'readonly',
      spawnFn: recordingSpawn([])
    })
    assert.equal(pi.ok, true)
    assert.equal(pi.reply, 'pi answers')
    assert.equal(pi.sessionHandle, 'pi-sess-9')
  })

  await checkAsync('custom plain-text stdout becomes the reply', async () => {
    process.env.FATIAO_FAKE_DRIVER = 'custom'
    const result = await adapter.runCliTurn({
      participantId: 'p-plain',
      driver: 'custom',
      customCommand: scriptPath,
      prompt: 'plain',
      workdir: root,
      permissionMode: 'readonly',
      spawnFn: recordingSpawn([])
    })
    assert.equal(result.ok, true)
    assert.equal(result.reply, 'hello world')
    assert.equal(result.sessionHandle, undefined)
  })

  await checkAsync('custom without customCommand is E_CLI_NOT_FOUND', async () => {
    const result = await adapter.runCliTurn({
      participantId: 'p-nocmd',
      driver: 'custom',
      prompt: 'hi',
      workdir: root,
      permissionMode: 'readonly',
      spawnFn: recordingSpawn([])
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'E_CLI_NOT_FOUND')
  })

  await checkAsync('missing binary is E_CLI_NOT_FOUND', async () => {
    const result = await adapter.runCliTurn({
      participantId: 'p-missing',
      driver: 'custom',
      customCommand: join(root, 'does-not-exist-cli'),
      prompt: 'hi',
      workdir: root,
      permissionMode: 'readonly'
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'E_CLI_NOT_FOUND')
    assert.equal(typeof result.message, 'string')
  })

  // ── (e) cancellation kills the tree ───────────────────────────────────────
  function pidAlive(pid) {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  async function waitFor(predicate, timeoutMs = 5000) {
    const started = Date.now()
    while (Date.now() - started < timeoutMs) {
      const value = predicate()
      if (value) return value
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error('timed out waiting for predicate')
  }

  function treePids() {
    const file = readdirSync(root).find((name) => name.startsWith('gc-') && name.endsWith('.pid'))
    if (!file) return undefined
    const parentPid = Number(file.slice(3, -4))
    const grandchildPid = Number(readFileSync(join(root, file), 'utf8').trim())
    return { file, parentPid, grandchildPid }
  }

  function forgetTreeFiles() {
    for (const name of readdirSync(root)) {
      if (name.startsWith('gc-') && name.endsWith('.pid')) rmSync(join(root, name), { force: true })
    }
  }

  async function assertTreeDead(pids) {
    await waitFor(() => !pidAlive(pids.parentPid) && !pidAlive(pids.grandchildPid))
  }

  await checkAsync('AbortSignal cancels the turn and kills child + grandchild', async () => {
    forgetTreeFiles()
    process.env.FATIAO_FAKE_DRIVER = 'custom'
    const controller = new AbortController()
    const running = adapter.runCliTurn({
      participantId: 'p-abort',
      driver: 'custom',
      customCommand: scriptPath,
      prompt: 'cancel please',
      workdir: root,
      permissionMode: 'readonly',
      signal: controller.signal,
      spawnFn: recordingSpawn([])
    })
    const pids = await waitFor(treePids)
    assert.equal(pidAlive(pids.grandchildPid), true)
    controller.abort()
    const result = await running
    assert.equal(result.ok, false)
    assert.equal(result.code, 'E_CLI_CANCELLED')
    assert.equal(result.sessionHandle, 'sess-cancel')
    await assertTreeDead(pids)
  })

  await checkAsync('cancelCliTurn kills the tree by participantId', async () => {
    forgetTreeFiles()
    process.env.FATIAO_FAKE_DRIVER = 'custom'
    const running = adapter.runCliTurn({
      participantId: 'p-cancel',
      driver: 'custom',
      customCommand: scriptPath,
      prompt: 'cancel please',
      workdir: root,
      permissionMode: 'readonly',
      spawnFn: recordingSpawn([])
    })
    const pids = await waitFor(treePids)
    assert.equal(adapter.cancelCliTurn('p-cancel'), true)
    const result = await running
    assert.equal(result.ok, false)
    assert.equal(result.code, 'E_CLI_CANCELLED')
    await assertTreeDead(pids)
    assert.equal(adapter.cancelCliTurn('p-cancel'), false)
    assert.equal(adapter.cancelCliTurn('never-started'), false)
  })

  await checkAsync('pre-aborted signal never spawns', async () => {
    const controller = new AbortController()
    controller.abort()
    const sink = []
    const result = await adapter.runCliTurn({
      participantId: 'p-preabort',
      driver: 'custom',
      customCommand: scriptPath,
      prompt: 'x',
      workdir: root,
      permissionMode: 'readonly',
      signal: controller.signal,
      spawnFn: recordingSpawn(sink)
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'E_CLI_CANCELLED')
    assert.equal(sink.length, 0)
  })

  await checkAsync('timeoutMs is E_CLI_TIMEOUT and kills the tree', async () => {
    forgetTreeFiles()
    process.env.FATIAO_FAKE_DRIVER = 'custom'
    const running = adapter.runCliTurn({
      participantId: 'p-timeout',
      driver: 'custom',
      customCommand: scriptPath,
      prompt: 'cancel please',
      workdir: root,
      permissionMode: 'readonly',
      timeoutMs: 1200,
      spawnFn: recordingSpawn([])
    })
    const pids = await waitFor(treePids)
    const result = await running
    assert.equal(result.ok, false)
    assert.equal(result.code, 'E_CLI_TIMEOUT')
    await assertTreeDead(pids)
  })

  // ── probing ───────────────────────────────────────────────────────────────
  await checkAsync('probe finds a real executable + version, no secret read', async () => {
    const probe = await adapter.probeCliDriver('custom', { customCommand: scriptPath })
    assert.equal(probe.driver, 'custom')
    assert.equal(probe.available, true)
    assert.equal(probe.binaryPath.endsWith('fake-cli.mjs'), true)
    assert.equal(probe.version, 'fake-cli 1.2.3')
    assert.equal(['authenticated', 'unauthenticated', 'unknown'].includes(probe.authStatus), true)
  })

  await checkAsync('prose `claude auth status` does not throw or fail the probe', async () => {
    const originalPath = process.env.PATH
    process.env.PATH = `${claudeBin}${delimiter}${originalPath ?? ''}`
    try {
      // Before #259 a second bare JSON.parse ran on prose and rejected the probe.
      const probe = await adapter.probeCliDriver('claude-code', { timeoutMs: 5_000 })
      assert.equal(probe.driver, 'claude-code')
      assert.equal(probe.available, true, probe.error)
      assert.equal(typeof probe.binaryPath, 'string')
      assert.equal(existsSync(probe.binaryPath), true)
      assert.equal(probe.version, 'fake-claude 9.9.9')
      assert.equal(['authenticated', 'unauthenticated', 'unknown'].includes(probe.authStatus), true)
      assert.equal(probe.error, undefined)
    } finally {
      if (originalPath === undefined) delete process.env.PATH
      else process.env.PATH = originalPath
    }
  })

  await checkAsync('absolute customCommand resolves via existsSync with no where/which on PATH', async () => {
    const originalPath = process.env.PATH
    const emptyBin = join(root, 'empty-bin')
    mkdirSync(emptyBin, { recursive: true })
    // With only this empty dir on PATH, `where`/`which` cannot be spawned at all;
    // the absolute path must be accepted directly (the #257 Windows bug).
    process.env.PATH = emptyBin
    try {
      const probe = await adapter.probeCliDriver('custom', { customCommand: absoluteCli, timeoutMs: 5_000 })
      assert.equal(probe.available, true, probe.error)
      assert.equal(probe.binaryPath, absoluteCli)
      assert.equal(probe.version, 'fake-cli 1.2.3')

      const missing = await adapter.probeCliDriver('custom', { customCommand: join(root, 'nope-absolute-cli') })
      assert.equal(missing.available, false)
      assert.match(missing.error, /E_CLI_NOT_FOUND/)
      assert.equal(missing.binaryPath, undefined)
    } finally {
      if (originalPath === undefined) delete process.env.PATH
      else process.env.PATH = originalPath
    }
  })

  await checkAsync('probe reports not-found without throwing', async () => {
    const probe = await adapter.probeCliDriver('custom', { customCommand: join(root, 'nope-cli') })
    assert.equal(probe.available, false)
    assert.equal(typeof probe.error, 'string')
    assert.match(probe.error, /E_CLI_NOT_FOUND/)
    assert.equal(probe.binaryPath, undefined)
  })

  await checkAsync('probeAllCliDrivers covers every driver kind', async () => {
    const probes = await adapter.probeAllCliDrivers()
    assert.deepEqual(
      probes.map((probe) => probe.driver),
      ['claude-code', 'codex', 'pi', 'custom']
    )
    for (const probe of probes) {
      assert.equal(typeof probe.available, 'boolean')
      assert.equal(['authenticated', 'unauthenticated', 'unknown'].includes(probe.authStatus), true)
    }
  })

  // ── (f) reset ────────────────────────────────────────────────────────────
  check('resetCliSessionHandle clears the handle and leaves the input intact', () => {
    const meta = { participantId: 'bot-cli', sessionHandle: 'sess-abc', driver: 'claude-code' }
    const reset = adapter.resetCliSessionHandle(meta)
    assert.equal('sessionHandle' in reset, false)
    assert.equal(reset.participantId, 'bot-cli')
    assert.equal(reset.driver, 'claude-code')
    assert.notEqual(reset, meta)
    assert.equal(meta.sessionHandle, 'sess-abc')
    const empty = adapter.resetCliSessionHandle({ participantId: 'x' })
    assert.deepEqual(empty, { participantId: 'x' })
  })

  // ── (g) Windows spawn planning (CVE-2024-27980) ───────────────────────────
  check('planCliSpawn leaves POSIX argv untouched', () => {
    for (const platform of ['linux', 'darwin']) {
      const args = ['-p', 'hello world', '--mode', 'json']
      const planned = adapter.planCliSpawn('claude', args, platform)
      assert.equal(planned.command, 'claude')
      assert.deepEqual(planned.args, args)
      assert.notEqual(planned.args, args, 'args must be a copy')
      assert.equal('windowsVerbatimArguments' in planned, false)
    }
    const exe = 'C:\\Program Files\\nodejs\\node.exe'
    const direct = adapter.planCliSpawn(exe, ['--version'], 'linux')
    assert.equal(direct.command, exe)
    assert.deepEqual(direct.args, ['--version'])
    assert.equal(direct.windowsVerbatimArguments, undefined)
  })

  check('planCliSpawn wraps .cmd and .bat shims via cmd.exe', () => {
    for (const shim of ['claude.cmd', 'codex.bat', 'C:\\Users\\me\\AppData\\Roaming\\npm\\pi.CMD']) {
      const planned = adapter.planCliSpawn(shim, ['-p', 'hi'], 'win32')
      assert.match(planned.command, /cmd\.exe$/i)
      assert.deepEqual(planned.args.slice(0, 3), ['/d', '/s', '/c'])
      assert.equal(planned.args.length, 4)
      assert.equal(planned.windowsVerbatimArguments, true)
      // `/s` strips the outer pair ⇒ the exe token stays quoted.
      assert.equal(planned.args[3].startsWith(`""${shim}"`), true, planned.args[3])
      assert.equal(planned.args[3].endsWith('""'), true, planned.args[3])
      assert.equal(planned.args[3].includes('"-p" "hi"'), true, planned.args[3])
    }
  })

  check('planCliSpawn wraps bare npm shim names on win32', () => {
    for (const bare of ['claude', 'codex', 'pi']) {
      const planned = adapter.planCliSpawn(bare, ['--version'], 'win32')
      assert.match(planned.command, /cmd\.exe$/i)
      assert.deepEqual(planned.args, ['/d', '/s', '/c', `""${bare}" "--version""`])
      assert.equal(planned.windowsVerbatimArguments, true)
    }
  })

  check('planCliSpawn keeps spaces and collapses newlines in the cmd line', () => {
    const shim = 'C:\\Program Files\\nodejs\\claude.cmd'
    const prompt = 'line one\nline two\r\nline three'
    const planned = adapter.planCliSpawn(shim, ['-p', prompt], 'win32')
    const line = planned.args[3]
    assert.equal(line.includes(shim), true, line)
    assert.equal(line.includes('"line one line two line three"'), true, line)
    assert.equal(/[\r\n]/.test(line), false, `newline survived: ${JSON.stringify(line)}`)
    // One argv token per quoted token: the prompt never splits the command line.
    assert.equal(line.split('"').length - 1, 8, line)
  })

  check('planCliSpawn escapes internal double quotes for cmd.exe', () => {
    const planned = adapter.planCliSpawn('claude.cmd', ['-p', 'say "hi"'], 'win32')
    assert.equal(planned.args[3].includes('"say \\"hi\\""'), true, planned.args[3])
  })

  check('planCliSpawn spawns explicit .exe paths directly on win32', () => {
    for (const exe of ['C:\\Program Files\\nodejs\\node.exe', 'node.exe']) {
      const args = ['--version']
      const planned = adapter.planCliSpawn(exe, args, 'win32')
      assert.equal(planned.command, exe)
      assert.deepEqual(planned.args, args)
      assert.equal('windowsVerbatimArguments' in planned, false)
    }
  })

  // ── static invariants ────────────────────────────────────────────────────
  check('both spawn sites go through planCliSpawn', () => {
    const source = readFileSync(join(here, 'cliA2aAdapter.ts'), 'utf8')
    assert.equal(source.split('planCliSpawn(').length - 1 >= 3, true, 'definition + 2 call sites')
    assert.equal(/nodeSpawn\(command, args,/.test(source), false, 'runCapture must plan first')
    assert.equal(/spawnFn\(command, args,/.test(source), false, 'runCliTurn must plan first')
  })

  check('module never reads credential files or prints', () => {
    const source = readFileSync(join(here, 'cliA2aAdapter.ts'), 'utf8')
    assert.equal(/readFileSync|readFile\(/.test(source), false)
    assert.equal(/console\.(log|info|debug|warn)/.test(source), false)
    assert.equal(/dangerously-skip-permissions|dangerously-bypass/.test(source), false)
  })

  check('each driver kind is covered by a command mapping', () => {
    assert.deepEqual(adapter.CLI_DRIVER_KINDS, ['claude-code', 'codex', 'pi', 'custom'])
    for (const kind of ['claude-code', 'codex', 'pi']) {
      assert.equal(typeof adapter.CLI_BINARIES[kind], 'string')
    }
    assert.equal(existsSync(scriptPath), true)
  })

  console.log(`\ncliA2aAdapter: ${passed} passed, ${failed} failed`)
  if (failures.length) {
    console.log(`failures:\n${failures.map((name) => `  · ${name}`).join('\n')}`)
    process.exitCode = 1
  }
  rmSync(root, { recursive: true, force: true })
}

await main()
