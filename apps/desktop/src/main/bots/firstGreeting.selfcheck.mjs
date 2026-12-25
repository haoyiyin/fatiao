#!/usr/bin/env node
/**
 * bots/firstGreeting.selfcheck — #275: a newly created bot greets ONCE.
 *
 * Run: cd apps/desktop && ../../node_modules/.bin/tsx src/main/bots/firstGreeting.selfcheck.mjs
 *
 * Why this gate exists: the greeting is fire-and-forget from `bots:create`, so
 * nothing in the typecheck can prove it (a) reaches the bot's OWN main chat,
 * (b) never stacks a second hello on a bot that already talked, (c) still says
 * something when no model is configured / the call throws / it times out, and
 * (d) never delays the IPC reply. Each of those is a silent-data / stuck-state
 * failure mode, so each is asserted here.
 *
 * Covered:
 *   (i)    the model path: name + soul + UI locale go INTO the prompt, the answer
 *          is stored as an `assistant` message in `main_<botId>`, notify fires;
 *   (ii)   fallback: no model / a throw / a timeout / an empty answer ⇒ the
 *          localized welcome, still stored, source 'fallback';
 *   (iii)  skips: `default`, a bot whose main chat already has a transcript, a
 *          re-entrant call, a bot deleted mid-flight, an unsafe id;
 *   (iv)   the store-not-ready path is a skip, not a throw;
 *   (v)    the text cleaner (fences, quotes, cap);
 *   (vi)   wiring: `bots:create` calls it WITHOUT awaiting (non-blocking);
 *   (viii) #275 integration polish: the notify asks for a LIVE rehydrate
 *          (`transcriptUpdated` survives the draft filter end-to-end), and the
 *          greeting uses the bot's own `defaultModel` when it has one;
 *   (vii)  three mutation proofs: dropping the has-messages guard, the default-bot
 *          guard, or the post-model bot re-check each turns a shipped assertion red.
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SHIPPED = join(HERE, 'firstGreeting.ts')
const { sendBotFirstGreeting, fallbackGreeting, normalizeGreetingLocale, cleanGreetingText, greetingPrompt, readUiLocale } = await import(
  pathToFileURL(SHIPPED).href
)
const { createBot, removeBotRecord } = await import(pathToFileURL(join(HERE, 'store.ts')).href)
const { DEFAULT_BOT_ID } = await import(pathToFileURL(join(HERE, 'types.ts')).href)
const { setSessionsDataRoot, ensureSessionDir } = await import(pathToFileURL(join(HERE, '..', 'session', 'store.ts')).href)

let pass = 0
let fail = 0
const check = async (name, fn) => {
  try {
    await fn()
    pass++
    console.log(`PASS ${name}`)
  } catch (err) {
    fail++
    console.error(`FAIL ${name} — ${err instanceof Error ? err.message : String(err)}`)
  }
}
const assert = {
  ok: (cond, msg) => {
    if (!cond) throw new Error(msg || 'expected truthy')
  },
  equal: (a, b, msg) => {
    if (a !== b) throw new Error(`${msg || 'not equal'}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`)
  },
}

// ── fixtures ───────────────────────────────────────────────────────────────
const roots = []
const freshRoot = (label) => {
  const dir = mkdtempSync(join(tmpdir(), `fatiao-greet-${label}-`))
  roots.push(dir)
  mkdirSync(join(dir, 'sessions'), { recursive: true })
  return dir
}
/** All stored assistant texts of one main chat, in file order. */
const storedTexts = (root, botId) => {
  const dir = join(root, 'sessions', `main_${botId}`, 'transcripts')
  const out = []
  let files = []
  try {
    files = readdirSync(dir).filter((n) => n.endsWith('.jsonl'))
  } catch {
    return out
  }
  for (const f of files) {
    for (const line of readFileSync(join(dir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const row = JSON.parse(line)
        const msg = row?.message ?? row
        if (msg?.role === 'assistant') {
          for (const block of msg.content ?? []) if (block?.type === 'text') out.push(block.text)
        }
      } catch {
        /* not a message row */
      }
    }
  }
  return out
}
const transcriptFiles = (root, botId) => {
  try {
    return readdirSync(join(root, 'sessions', `main_${botId}`, 'transcripts')).filter((n) => n.endsWith('.jsonl'))
  } catch {
    return []
  }
}
/** A pre-existing conversation: the bot's main chat already holds a transcript. */
const seedTranscript = (botId) => {
  ensureSessionDir(`main_${botId}`)
  const dir = join(ROOT, 'sessions', `main_${botId}`, 'transcripts')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '2026-01-01T00-00-00Z_seed.jsonl'), '{}\n')
}
const newBot = (root, extra = {}) => createBot(root, { name: 'Mira', soul: 'Dry, brief, a little wry.', ...extra })

// ── (iv) store not initialized: a skip, never a throw ───────────────────────
// MUST run before any setSessionsDataRoot call (the session store is a module
// singleton and the first root wins for this process).
await check('(iv) an uninitialized session store is a skip, not a throw', async () => {
  const root = freshRoot('nostore')
  const bot = newBot(root)
  const res = await sendBotFirstGreeting(root, bot, { complete: async () => null, notify: () => {} })
  assert.equal(res.written, false, 'must not claim a write')
  assert.equal(res.reason, 'no-session-store', 'reason')
})

const ROOT = freshRoot('main')
setSessionsDataRoot(ROOT)

// ── (i) the model path ─────────────────────────────────────────────────────
await check('(i) the model answer is stored in main_<botId> and notify fires', async () => {
  const bot = newBot(ROOT)
  const seen = []
  const notified = []
  const res = await sendBotFirstGreeting(ROOT, bot, {
    complete: async (system, user) => {
      seen.push({ system, user })
      return { text: '  我是 Mira。今天想先做点什么？  ' }
    },
    notify: (sid) => notified.push(sid),
    locale: () => 'zh',
  })
  assert.equal(res.written, true, JSON.stringify(res))
  assert.equal(res.source, 'model', 'source')
  assert.equal(res.sessionId, `main_${bot.id}`, 'sessionId')
  assert.equal(seen.length, 1, 'exactly one model call')
  assert.equal(notified.length, 1, 'exactly one notification')
  assert.equal(notified[0], `main_${bot.id}`, 'notified session')
  const texts = storedTexts(ROOT, bot.id)
  assert.equal(texts.length, 1, 'one stored message')
  assert.equal(texts[0], '我是 Mira。今天想先做点什么？', 'stored text is trimmed')
})

await check('(i) name, soul and UI locale all reach the prompt', async () => {
  const bot = newBot(ROOT, { name: 'Otto', soul: 'Dogged, allergic to adjectives.' })
  let prompt = null
  await sendBotFirstGreeting(ROOT, bot, {
    complete: async (system, user) => {
      prompt = { system, user }
      return { text: 'Hallo, ich bin Otto.' }
    },
    notify: () => {},
    locale: () => 'de',
  })
  assert.ok(/greeting/i.test(prompt.system), 'system must describe the task')
  assert.ok(prompt.user.includes('Name: Otto'), 'name missing from prompt')
  assert.ok(prompt.user.includes('Dogged, allergic to adjectives.'), 'soul missing from prompt')
  assert.ok(prompt.user.includes('UI language: de'), 'locale missing from prompt')
  assert.ok(storedTexts(ROOT, bot.id).includes('Hallo, ich bin Otto.'), 'answer stored')
})

await check('(i) a bot with no soul still gets a usable prompt', async () => {
  const prompt = greetingPrompt({ id: 'x', name: 'Bare', createdAt: 0, updatedAt: 0 }, 'en')
  assert.ok(prompt.user.includes('Persona: (none given'), prompt.user)
})

await check('(i) the stored row is an assistant message, not a hand-rolled line', async () => {
  const bot = newBot(ROOT)
  await sendBotFirstGreeting(ROOT, bot, {
    complete: async () => ({ text: 'hello there' }),
    notify: () => {},
    locale: () => 'en',
  })
  const dir = join(ROOT, 'sessions', `main_${bot.id}`, 'transcripts')
  const file = readdirSync(dir).find((n) => n.endsWith('.jsonl'))
  const rows = readFileSync(join(dir, file), 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l))
  const msg = rows.find((r) => (r?.message ?? r)?.role === 'assistant')
  assert.ok(msg, 'no assistant row')
  const body = msg.message ?? msg
  assert.equal(body.provider, 'fatiao-app', 'app-authored provider')
  assert.equal(body.model, 'bot-greeting', 'app-authored model')
  assert.equal(body.stopReason, 'stop', 'stopReason')
})

// ── (ii) fallbacks ─────────────────────────────────────────────────────────
await check('(ii) no model configured ⇒ localized welcome, still stored', async () => {
  const bot = newBot(ROOT)
  const res = await sendBotFirstGreeting(ROOT, bot, { complete: async () => null, notify: () => {}, locale: () => 'zh' })
  assert.equal(res.written, true, JSON.stringify(res))
  assert.equal(res.source, 'fallback', 'source')
  assert.equal(storedTexts(ROOT, bot.id)[0], fallbackGreeting('zh', 'Mira'), 'zh welcome')
})

await check('(ii) a thrown completion ⇒ fallback, no propagtion', async () => {
  const bot = newBot(ROOT)
  const res = await sendBotFirstGreeting(ROOT, bot, {
    complete: async () => {
      throw new Error('502 from the provider')
    },
    notify: () => {},
    locale: () => 'en',
  })
  assert.equal(res.source, 'fallback', 'source')
  assert.equal(storedTexts(ROOT, bot.id)[0], fallbackGreeting('en', 'Mira'), 'en welcome')
})

await check('(ii) a timeout ⇒ fallback within the cap', async () => {
  const bot = newBot(ROOT)
  const started = Date.now()
  const res = await sendBotFirstGreeting(ROOT, bot, {
    complete: () => new Promise(() => {}), // never resolves
    notify: () => {},
    locale: () => 'en',
    timeoutMs: 25,
  })
  const elapsed = Date.now() - started
  assert.equal(res.source, 'fallback', 'source')
  assert.ok(elapsed < 2_000, `took ${elapsed}ms — the cap did not fire`)
  assert.equal(storedTexts(ROOT, bot.id).length, 1, 'fallback stored')
})

await check('(ii) an empty / whitespace answer ⇒ fallback', async () => {
  const bot = newBot(ROOT)
  const res = await sendBotFirstGreeting(ROOT, bot, {
    complete: async () => ({ text: '   \n  ' }),
    notify: () => {},
    locale: () => 'zh',
  })
  assert.equal(res.source, 'fallback', 'source')
})

await check('(ii) a notifier that throws never undoes the stored greeting', async () => {
  const bot = newBot(ROOT)
  const res = await sendBotFirstGreeting(ROOT, bot, {
    complete: async () => ({ text: 'still here' }),
    notify: () => {
      throw new Error('window gone')
    },
    locale: () => 'en',
  })
  assert.equal(res.written, true, 'write stands')
  assert.equal(storedTexts(ROOT, bot.id)[0], 'still here', 'text stored')
})

// ── (iii) skips ────────────────────────────────────────────────────────────
await check('(iii) default is never greeted', async () => {
  let called = 0
  const res = await sendBotFirstGreeting(
    ROOT,
    { id: DEFAULT_BOT_ID, name: 'Fatiao', soul: 'x' },
    {
      complete: async () => {
        called++
        return { text: 'nope' }
      },
      notify: () => {},
      locale: () => 'zh',
    },
  )
  assert.equal(res.written, false, 'must skip')
  assert.equal(res.reason, 'default-bot', 'reason')
  assert.equal(called, 0, 'no model call for default')
  assert.equal(transcriptFiles(ROOT, '').length, 0, 'no main chat transcript written')
})

await check('(iii) a bot whose main chat already talked is not greeted again', async () => {
  const bot = newBot(ROOT)
  // Pre-existing conversation = any transcript file in the bot's main chat.
  seedTranscript(bot.id)
  let called = 0
  const res = await sendBotFirstGreeting(ROOT, bot, {
    complete: async () => {
      called++
      return { text: 'again?' }
    },
    notify: () => {},
    locale: () => 'en',
  })
  assert.equal(res.reason, 'has-messages', 'reason')
  assert.equal(called, 0, 'no model call')
  assert.equal(transcriptFiles(ROOT, bot.id).length, 1, 'no second transcript')
  assert.equal(storedTexts(ROOT, bot.id).length, 0, 'nothing appended')
})

await check('(iii) a re-entrant call for the same bot is turned away', async () => {
  const bot = newBot(ROOT)
  let release
  const gate = new Promise((r) => {
    release = r
  })
  const first = sendBotFirstGreeting(ROOT, bot, {
    complete: async () => {
      await gate
      return { text: 'first and only' }
    },
    notify: () => {},
    locale: () => 'en',
  })
  // Let the first call reach the model, then race a second one.
  await new Promise((r) => setTimeout(r, 10))
  const second = await sendBotFirstGreeting(ROOT, bot, { complete: async () => ({ text: 'second' }), notify: () => {} })
  assert.equal(second.reason, 'in-flight', 'reason')
  release()
  const one = await first
  assert.equal(one.written, true, 'first one still lands')
  assert.equal(transcriptFiles(ROOT, bot.id).length, 1, 'exactly one transcript')
  assert.equal(storedTexts(ROOT, bot.id)[0], 'first and only', 'second never overwrote it')
})

await check('(iii) a bot deleted while the model was thinking is not resurrected', async () => {
  const bot = newBot(ROOT)
  const res = await sendBotFirstGreeting(ROOT, bot, {
    complete: async () => {
      removeBotRecord(ROOT, bot.id) // the user deleted it mid-flight
      return { text: 'hello from the dead' }
    },
    notify: () => {},
    locale: () => 'en',
  })
  assert.equal(res.reason, 'bot-gone', 'reason')
  assert.equal(transcriptFiles(ROOT, bot.id).length, 0, 'no folder resurrected')
})

await check('(iii) an unsafe bot id is a skip, not a path escape', async () => {
  for (const id of ['../evil', '', 'a/b']) {
    const res = await sendBotFirstGreeting(ROOT, { id, name: 'x', soul: '' }, { complete: async () => null, notify: () => {} })
    assert.equal(res.written, false, `id ${JSON.stringify(id)} must skip`)
  }
})

// ── (v) text normalization ─────────────────────────────────────────────────
await check('(v) fenced / quoted answers are unwrapped, long ones capped', async () => {
  assert.equal(cleanGreetingText('```text\nhi there\n```'), 'hi there', 'fence')
  assert.equal(cleanGreetingText('"hi there"'), 'hi there', 'ascii quote')
  assert.equal(cleanGreetingText('“hi there”'), 'hi there', 'curly quote')
  assert.equal(cleanGreetingText('   '), '', 'blank')
  assert.equal(cleanGreetingText(null), '', 'non-string')
  const long = cleanGreetingText('a'.repeat(2_000))
  assert.ok(long.length <= 601, `cap not applied: ${long.length}`)
  assert.ok(long.endsWith('…'), 'cap marker')
})

await check('(v) the localized welcome covers all 9 desktop locales', async () => {
  const locales = ['zh', 'zh-hant', 'en', 'ja', 'ko', 'ar', 'es', 'ru', 'vi']
  const greetingEn = fallbackGreeting('en', 'Mira')
  for (const locale of locales) {
    const text = fallbackGreeting(locale, 'Mira')
    assert.ok(typeof text === 'string' && text.trim().length > 0, `${locale}: non-empty greeting`)
    assert.ok(text.includes('Mira'), `${locale}: bot name interpolated`)
    if (locale !== 'en') {
      assert.ok(!text.includes("Tell me what you'd like to get done"), `${locale}: not the English fallback`)
      assert.ok(text !== greetingEn, `${locale}: must not be English`)
    }
  }
  assert.ok(fallbackGreeting('zh', 'Mira').startsWith('你好'), 'zh greeting')
  assert.ok(fallbackGreeting('zh-hant', 'Mira').includes('有什麼想做的'), 'zh-hant greeting is Traditional')
  assert.ok(fallbackGreeting('ja', 'Mira').includes('こんにちは'), 'ja greeting')
  assert.ok(fallbackGreeting('ko', 'Mira').includes('안녕하세요'), 'ko greeting')
  assert.ok(fallbackGreeting('ar', 'Mira').includes('مرحبًا'), 'ar greeting')
  assert.ok(fallbackGreeting('es', 'Mira').includes('Hola'), 'es greeting')
  assert.ok(fallbackGreeting('ru', 'Mira').includes('Привет'), 'ru greeting')
  assert.ok(fallbackGreeting('vi', 'Mira').includes('Xin chào'), 'vi greeting')
})

await check('(v) locale tags normalize to the 9 shipped greeting families', async () => {
  const cases = {
    zh: ['zh', 'zh-CN', 'zh_SG', 'ZH-hans'],
    'zh-hant': ['zh-hant', 'zh-Hant', 'zh-TW', 'zh_HK', 'zh-MO'],
    en: ['en', 'en-US', 'fr', '', 'de-DE'],
    ja: ['ja', 'ja-JP'],
    ko: ['ko', 'ko-KR'],
    ar: ['ar', 'ar-SA', 'ar_EG'],
    es: ['es', 'es-ES'],
    ru: ['ru', 'ru-RU'],
    vi: ['vi', 'vi-VN'],
  }
  for (const [expected, tags] of Object.entries(cases)) {
    for (const tag of tags) {
      assert.equal(normalizeGreetingLocale(tag), expected, `${JSON.stringify(tag)} → ${expected}`)
    }
  }
  assert.ok(fallbackGreeting('zh-Hant', 'Mira').includes('有什麼想做的'), 'zh-Hant → zh-hant')
  assert.ok(fallbackGreeting('ja-JP', 'Mira').includes('こんにちは'), 'ja-JP → ja')
  assert.ok(fallbackGreeting('ar-SA', 'Mira').includes('مرحبًا'), 'ar-SA → ar')
})

await check('(v) UI locale comes from <dataRoot>/ui-locale first', async () => {
  const root = freshRoot('locale')
  writeFileSync(join(root, 'ui-locale'), 'ja\n')
  assert.equal(readUiLocale(root), 'ja', 'file wins')
  rmSync(join(root, 'ui-locale'))
  const before = process.env['FATIAO_UI_LOCALE']
  process.env['FATIAO_UI_LOCALE'] = 'ko'
  try {
    assert.equal(readUiLocale(root), 'ko', 'env fallback')
  } finally {
    if (before === undefined) delete process.env['FATIAO_UI_LOCALE']
    else process.env['FATIAO_UI_LOCALE'] = before
  }
})

// ── (vi) wiring: fire-and-forget, never awaited ────────────────────────────
await check('(vi) bots:create fires the greeting without awaiting it', async () => {
  const ipc = readFileSync(join(HERE, 'ipc.ts'), 'utf8')
  assert.ok(/import \{ sendBotFirstGreeting \} from '\.\/firstGreeting'/.test(ipc), 'not imported')
  const createAt = ipc.indexOf("ipcMain.handle('bots:create'")
  const handlerEnd = ipc.indexOf("ipcMain.handle('bots:update'")
  assert.ok(createAt >= 0 && handlerEnd > createAt, 'create handler not found')
  const body = ipc.slice(createAt, handlerEnd)
  assert.ok(/void sendBotFirstGreeting\(dataRoot, record\)\.catch\(/.test(body), 'hook missing / not fire-and-forget')
  assert.ok(!/await\s+sendBotFirstGreeting/.test(body), 'the IPC reply must not wait for the greeting')
  assert.ok(
    body.indexOf('void sendBotFirstGreeting') > body.indexOf('emitBotChangeEvent'),
    'the greeting must come after the bot is usable (change event first)',
  )
})

// ── (viii) #275 integration polish: live refresh, bot model, transport ─────
await check('(viii) the notify carries transcriptUpdated so the greeting renders live', async () => {
  const src = readFileSync(SHIPPED, 'utf8')
  assert.ok(
    /broadcastSessionChanged\(sessionId, false, \{ transcriptUpdated: true \}\)/.test(src),
    'a plain broadcast only refreshes the row — the transcript stays invisible until restart',
  )
  // The transport must forward the flag AND the draft filter must keep it: a bot's
  // main chat is still `draft: true` when its greeting is written.
  const ipcSrc = readFileSync(join(HERE, '..', 'sessionIpc.ts'), 'utf8')
  assert.ok(/effective\?\.transcriptUpdated \? \{ transcriptUpdated: true \}/.test(ipcSrc), 'sessionIpc drops transcriptUpdated')
  const storeSrc = readFileSync(join(HERE, '..', 'session', 'store.ts'), 'utf8')
  const hist = storeSrc.slice(storeSrc.indexOf('export function historyExtraFor'))
  assert.ok(
    /if \(extra\.transcriptUpdated\)[\s\S]{0,200}transcriptUpdated: true/.test(hist.slice(0, 800)),
    'historyExtraFor drops transcriptUpdated for a draft (that IS the bot main chat)',
  )
  const ctx = readFileSync(join(HERE, '..', '..', 'renderer', 'src', 'state', 'SessionContext.tsx'), 'utf8')
  assert.ok(/transcriptUpdated\?: boolean/.test(ctx), 'renderer payload type lost transcriptUpdated')
  assert.ok(/if \(p\.transcriptUpdated\)[\s\S]{0,400}_rehydrateIds\.current\.delete\(p\.sessionId\)/.test(ctx), 'the rehydrate mark is not dropped')
  assert.ok(/setRehydrateTick\(\(n\) => n \+ 1\)/.test(ctx), 'the active chat is never re-projected')
  assert.ok(/\}, \[store\.activeSessionId, rehydrateTick\]\)/.test(ctx), 'rehydrateTick is not a dep of the F4 effect')
})

await check('(viii) the greeting uses the bot own defaultModel', async () => {
  const src = readFileSync(SHIPPED, 'utf8')
  assert.ok(/realComplete\(defaultModel: BotRecord\['defaultModel'\]\)/.test(src), 'realComplete takes no model')
  assert.ok(/makeRefineCompleteSimple\(defaultModel \?\? null\)/.test(src), 'defaultModel never reaches the one-shot seam')
  assert.ok(/await realComplete\(bot\?\.defaultModel\)/.test(src), 'the bot record is not passed to realComplete')
  assert.ok(/Pick<BotRecord, 'id' \| 'name' \| 'soul' \| 'defaultModel'>/.test(src), 'Pick type hides defaultModel')
  const seam = readFileSync(join(HERE, '..', 'agent', 'refineOnceLlm.ts'), 'utf8')
  assert.ok(/resolveRefineModel\(modelOverride[\s\S]{0,600}if \(pinned\)/.test(seam), 'the seam ignores the override')
  // A pinned model must win over getMainSettings(): read the override branch first.
  assert.ok(
    seam.indexOf('if (pinned)') < seam.indexOf('getMainSettings()', seam.indexOf('async function resolveRefineModel')),
    'the global model still wins over the bot default',
  )
})

// ── (vii) mutation proofs ──────────────────────────────────────────────────
/** Copies the shipped module with one substring replaced, imports it, deletes it. */
async function withMutant(label, from, to, fn) {
  const original = readFileSync(SHIPPED, 'utf8')
  if (!original.includes(from)) throw new Error(`mutation anchor not found for ${label}: ${from}`)
  const path = join(HERE, `firstGreeting.mut-${process.pid}-${label}.ts`)
  writeFileSync(path, original.replace(from, to))
  try {
    const mod = await import(pathToFileURL(path).href)
    await fn(mod)
  } finally {
    rmSync(path, { force: true })
  }
}

await check('(vii) mutation — dropping the has-messages guard must be RED', async () => {
  const bot = newBot(ROOT)
  seedTranscript(bot.id)
  const shipped = await sendBotFirstGreeting(ROOT, bot, { complete: async () => ({ text: 'again' }), notify: () => {} })
  assert.equal(shipped.reason, 'has-messages', 'shipped module must skip')
  await withMutant(
    'guard',
    "if (hasTranscript(safeResolveSessionAbs(sessionId))) return { written: false, reason: 'has-messages' }",
    "if (false) return { written: false, reason: 'has-messages' }",
    async (mutant) => {
      const res = await mutant.sendBotFirstGreeting(ROOT, bot, {
        complete: async () => ({ text: 'again' }),
        notify: () => {},
        locale: () => 'en',
      })
      assert.equal(res.written, true, 'the mutant should have written — otherwise this proof proves nothing')
      assert.equal(transcriptFiles(ROOT, bot.id).length, 2, 'a second transcript is exactly the bug')
    },
  )
})

await check('(vii) mutation — dropping the default-bot guard must be RED', async () => {
  const target = { id: DEFAULT_BOT_ID, name: 'Fatiao', soul: 'x' }
  const shipped = await sendBotFirstGreeting(ROOT, target, { complete: async () => ({ text: 'nope' }), notify: () => {} })
  assert.equal(shipped.reason, 'default-bot', 'shipped module must skip')
  await withMutant(
    'default',
    "if (!botId || botId === DEFAULT_BOT_ID) return { written: false, reason: 'default-bot' }",
    "if (!botId) return { written: false, reason: 'default-bot' }",
    async (mutant) => {
      const res = await mutant.sendBotFirstGreeting(ROOT, target, {
        complete: async () => ({ text: 'nope' }),
        notify: () => {},
        locale: () => 'en',
      })
      assert.equal(res.reason === 'default-bot', false, 'the mutant must get past the guard')
    },
  )
})

await check('(vii) mutation — dropping the post-model bot re-check must be RED', async () => {
  const bot = newBot(ROOT)
  await withMutant(
    'gone',
    'if (!stillThere) return { written: false, reason: \'bot-gone\' }',
    'if (false) return { written: false, reason: \'bot-gone\' }',
    async (mutant) => {
      const res = await mutant.sendBotFirstGreeting(ROOT, bot, {
        complete: async () => {
          removeBotRecord(ROOT, bot.id)
          return { text: 'hello from the dead' }
        },
        notify: () => {},
        locale: () => 'en',
      })
      assert.equal(res.written, true, 'the mutant resurrects the deleted bot — that is the bug')
      assert.equal(transcriptFiles(ROOT, bot.id).length, 1, 'a tombstoned main chat was re-created')
    },
  )
})

for (const root of roots) {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    /* best-effort */
  }
}

console.log(`\n${pass} passed, ${fail} failed`)
if (fail > 0) process.exitCode = 1
