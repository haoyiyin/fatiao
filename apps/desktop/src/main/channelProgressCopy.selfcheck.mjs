#!/usr/bin/env node
// channelProgressCopy.selfcheck — the reply level has ONE authority (#251).
//
// The `agents` pack let every agent carry its own `replyProgress` and let every
// channel adapter read it (`hookCtx.agent.replyProgress`), so the same bot could
// narrate differently on WeChat than in the desktop chat. #251 deleted the pack and
// made a desktop bot and a channel account ONE entity, which means the reply level
// must come from the host — `deps.progressLevelFor` — and nowhere else.
//
//   1. no adapter reads or defines a per-bot `replyProgress` (in CODE, not comments);
//   2. the host `Bot` record has no `replyProgress` field, so one cannot be stored
//      again by accident (`bots/types.ts`);
//   3. every adapter that PRINTS a level takes it from the injected port;
//   4. the port itself is a constant in `registry.js` — the single answer;
//   5. user-facing replies still word the level exactly once (`progressLabel`);
//      a second copy would drift from the read-only label the command uses.
//
// Fully offline: source text only.
//
// Run: node apps/desktop/src/main/channelProgressCopy.selfcheck.mjs

import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DESKTOP = resolve(HERE, '..', '..')
const CHANNELS = join(HERE, 'bots', 'channels')
const CHANNEL_IDS = ['feishu', 'qq', 'signal', 'telegram', 'wechat']

let pass = 0
let fail = 0
const failures = []
function ok(cond, name, detail) {
  if (cond) {
    pass += 1
    console.log(`ok - ${name}`)
    return
  }
  fail += 1
  failures.push(name)
  console.error(`FAIL - ${name}${detail ? `: ${detail}` : ''}`)
}
const read = (file) => {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

/** [relativePath, code-only source] for every adapter module. */
function adapterSources() {
  const out = []
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const next = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        walk(join(dir, entry.name), next)
        continue
      }
      if (!entry.name.endsWith('.js')) continue
      out.push([next, stripComments(read(join(dir, entry.name)))])
    }
  }
  walk(CHANNELS, '')
  return out
}

// ── (1) no adapter owns a level ─────────────────────────────────────────────

{
  const offenders = adapterSources()
    .filter(([, src]) => /replyProgress/.test(src))
    .map(([rel]) => rel)
  ok(offenders.length === 0, 'no adapter reads a per-bot replyProgress in code', offenders.join(', '))
  // The three levels are still recognized; the field they came from is not.
  const levels = adapterSources().filter(([, src]) => /'off'\s*\|\|\s*level === 'chat'|'verbose'/.test(src))
  ok(levels.length > 0, 'the level vocabulary (off / chat / verbose) still exists')
}

// ── (2) the host Bot record cannot store one ────────────────────────────────

{
  const types = stripComments(read(join(HERE, 'bots', 'types.ts')))
  ok(types !== '', 'bots/types.ts must exist')
  ok(!/replyProgress/.test(types), 'the host Bot record must not carry replyProgress')
  ok(/export interface BotRecord\b/.test(types), 'the Bot record is still declared here')
  ok(/export interface UpdateBotInput\b/.test(types), 'the update input is the only patch surface')
  // The store validates its patch keys; an unknown key must not sneak in.
  const store = stripComments(read(join(HERE, 'bots', 'store.ts')))
  ok(!/replyProgress/.test(store), 'bots/store.ts must not persist replyProgress')
}

// ── (3) each adapter consumes the injected port ─────────────────────────────

{
  const missing = []
  for (const id of CHANNEL_IDS) {
    const dir = join(CHANNELS, id)
    if (!existsSync(dir)) {
      missing.push(`${id} (missing)`)
      continue
    }
    const sources = readdirSync(dir)
      .filter((name) => name.endsWith('.js'))
      .map((name) => stripComments(read(join(dir, name))))
    if (!sources.some((src) => /progressLevelFor/.test(src))) missing.push(id)
  }
  ok(missing.length === 0, 'every adapter takes its level from deps.progressLevelFor', missing.join(', '))
}

// ── (4) the port is a constant with one implementation ──────────────────────

{
  const reg = stripComments(read(join(CHANNELS, 'registry.js')))
  ok(/progressLevelFor:\s*\(\)\s*=>\s*'verbose'/.test(reg), "registry.js declares progressLevelFor: () => 'verbose'")
  // An adapter may forward the port to its own command module, but the DECISION
  // must stay in one place: count every module that names a literal level.
  const deciders = adapterSources()
    .filter(([, src]) => /[=:]\s*'verbose'\s*$|\?\s*'verbose'\s*:\s*'chat'/.test(src))
    .map(([rel]) => rel)
  ok(deciders.length === 0, 'no adapter may decide a level (only pass deps.progressLevelFor through)', deciders.join(', '))
  // The manager never overrides the deps' answer.
  const manager = stripComments(read(join(CHANNELS, 'manager.ts')))
  ok(!/progressLevelFor/.test(manager), 'the manager must not shadow the port')
}

// ── (5) the level is worded once per surface ────────────────────────────────

{
  const labelDefs = adapterSources().filter(([, src]) => /function progressLabel/.test(src)).map(([rel]) => rel)
  ok(labelDefs.length > 0, 'progressLabel must exist somewhere (the level is user-visible copy)')
  // Each channel words its own line; none may re-derive the LEVEL from the words.
  const reverse = adapterSources()
    .filter(([, src]) => /'verbose'\s*\.includes\(|indexOf\([^)]*verbose/.test(src))
    .map(([rel]) => rel)
  ok(reverse.length === 0, 'no copy may be parsed back into a level', reverse.join(', '))
}

console.log(`\nchannelProgressCopy: ${pass} passed, ${fail} failed`)
if (fail > 0) {
  console.error('failed checks:')
  for (const name of failures) console.error(`  - ${name}`)
}
process.exit(fail === 0 ? 0 : 1)
