#!/usr/bin/env node
/**
 * submittedDraftNotRestored.selfcheck.mjs — QA-1027 L2a「已发送消息被留成会话草稿」。
 *
 * 实测（Win x64 打包版）：发送后新行 `draftText=""`（正确），但另一条 `RACEVICTIM4`
 * 行的 `draftText` 仍是 `RACEVICTIM4`；重开该会话 composer 预填这段文本，按 Enter 会
 * 重复发送。两个成因都在 `chat/ChatComposer.tsx`：
 *   1. `send()` 清空之后，草稿回写的 cleanup 仍在跑，且 `stashNow` 读的是**当前**
 *      `storeRef.current.activeSessionId` —— 切换过会话就会把上一个会话文本写进新
 *      选中的那一行；`echoOfJustSent` 只挡同 tick 的恢复，不挡这条回写；
 *   2. 回滚路径（`ok === false` / catch）是唯一允许写回的地方。
 *
 * ChatComposer 是 React 组件（JSX + window.api + antd），node 里跑不起来；本条门按
 * `chat/composerDraftRestore.selfcheck.mjs` 的先例做**结构门**：每条断言都对着一条
 * 修复行，把它注释掉就会红（负向对照见 lane L2 报告）。
 *
 * Run: node apps/desktop/src/renderer/src/chat/submittedDraftNotRestored.selfcheck.mjs
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
/** Comment-blanked source: a commented-out fix line must NOT satisfy a gate, and
 *  these assertions are structural. The scanner keeps string literals intact so a
 *  `//` inside a string is not mistaken for a comment. */
function stripComments(code) {
  let out = ''
  let quote = null
  for (let i = 0; i < code.length; i += 1) {
    const c = code[i]
    if (quote) {
      out += c
      if (c === '\\') { out += code[i + 1] ?? ''; i += 1; continue }
      if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; out += c; continue }
    if (c === '/' && code[i + 1] === '/') { while (i < code.length && code[i] !== '\n') i += 1; continue }
    if (c === '/' && code[i + 1] === '*') { i += 2; while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) i += 1; i += 1; continue }
    out += c
  }
  return out
}

const src = stripComments(readFileSync(join(here, 'ChatComposer.tsx'), 'utf8'))

let failures = 0
function check(name, fn) {
  try {
    fn()
    console.log(`PASS ${name}`)
  } catch (err) {
    failures += 1
    console.error(`FAIL ${name}: ${err && err.message}`)
  }
}

/** Body of one `const <name> = useCallback(...)` up to its dep array. */
function callbackBody(name) {
  const start = src.indexOf(`const ${name} = useCallback(`)
  assert.ok(start > 0, `${name} is discoverable in ChatComposer.tsx`)
  const end = src.indexOf('\n  }, [', start)
  assert.ok(end > start, `${name} dep array is discoverable`)
  return src.slice(start, end)
}

function sendBody() {
  const start = src.indexOf('const send = useCallback(')
  assert.ok(start > 0, 'send() is discoverable')
  const end = src.indexOf('\n  }, [store.activeSessionId, onSend', start)
  assert.ok(end > start, 'send() dep array is discoverable')
  return src.slice(start, end)
}

const stash = callbackBody('stashNow')
const persist = callbackBody('persistDraft')
const send = sendBody()
// Comment-blanked source, so the anchor is CODE: the once-per-session ref.
const effectStart = src.indexOf('const restoredSidRef = useRef')
const effect = src.slice(effectStart, src.indexOf('}, [store.activeSessionId, draftAttachCount, draftTextLength, dispatch, stashNow])', effectStart))

// ── 1. 回写按「这段文本属于哪个 session」走，而不是当前选中 ──
check('1. stashNow/persistDraft take the session the TEXT belongs to (fix A: no cross-session write)', () => {
  assert.match(stash, /sidArg\?: string/, 'stashNow accepts an explicit session id')
  assert.match(stash, /const sid = sidArg \?\? storeRef\.current\.activeSessionId/, 'and only falls back to the live active id')
  assert.match(persist, /const sid = sidArg \?\? storeRef\.current\.activeSessionId/, 'persistDraft resolves the same way')
})

check('2. the draft-restore cleanup cleanses against the captured sid (fix A)', () => {
  assert.match(effect, /const sid = store\.activeSessionId/, 'fixture premise: the effect captures its own sid')
  assert.match(effect, /stashNow\(textRef\.current, attachmentsRef\.current, sid\)/, 'the cleanup passes that sid, not whatever is active when React runs it')
})

// ── 3. 已发送的文本永远不再变成草稿 ──
check('3. a write-back carrying the just-sent text is dropped (fix B: the sent-echo guard)', () => {
  assert.match(
    src,
    /const sentDraftRef = useRef<\{ sessionId: string; text: string; revision: number \} \| null>\(null\)/,
    'the sent record survives the run (unlike submittedRef, which is cleared when running flips false)',
  )
  assert.match(stash, /const sent = sentDraftRef\.current/, 'the guard reads the record')
  assert.match(
    stash,
    /if \(sent && sent\.sessionId === sid && sent\.text === text && sent\.revision === editRevisionRef\.current\) \{/,
    'it matches on (session, text, revision) — a newer draft is never suppressed',
  )
  assert.match(
    stash,
    /\{\s*composerStash\.delete\(sid\)\s*\n\s*persistDraft\('', undefined, sid\)\s*\n\s*return\s*\n\s*\}/,
    'a match clears BOTH carriers (in-memory stash + persisted draftText) instead of writing the text back',
  )
})

check('4. send() records the submission and retires the carried copies (fix B + L2b hand-off)', () => {
  assert.match(send, /sentDraftRef\.current = \{ sessionId: store\.activeSessionId, text: trimmed, revision: submittedRevision \}/, 'send records (session, text, revision)')
  assert.match(send, /dropCarriedDraft\(store\.activeSessionId\)/, "the session's carried draft is retired on send")
  assert.match(send, /clearAdoptedDraft\(\)/, 'and the adopted boot draft too (no resurrection on the next read)')
})

// ── 5. 回滚只在 ok === false / catch ──
check('5. rollback happens only on ok === false / catch, and it re-arms the draft', () => {
  const failReturn = send.indexOf('if (ok !== false) return')
  const firstRollback = send.indexOf('chipInputRef.current?.setText(originalDraft)')
  assert.ok(failReturn > 0, 'the success path returns before any restore')
  assert.ok(firstRollback > failReturn, 'and both restores live after it (no restore on success)')
  const clears = send.match(/sentDraftRef\.current = null/g) || []
  assert.equal(clears.length, 2, 'each rollback branch clears the sent record first, so the restore is not swallowed by the guard')
  assert.equal(
    (send.match(/persistDraft\(originalDraft, atts(?:,[^)]*)?\)/g) || []).length,
    2,
    'both branches put the text back (success never reaches them)',
  )
})

console.log(failures === 0 ? '\nall submitted-draft checks passed' : `\n${failures} failed`)
process.exit(failures === 0 ? 0 : 1)
