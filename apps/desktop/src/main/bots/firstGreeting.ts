import { loadPiSessionManager } from '../agent/piSessionLoader'
// bots/firstGreeting.ts — #275: a NEWLY CREATED bot greets its user once.
//
// Why this exists at all: #183 gave every install a "Getting started" cron row that
// fired at 21:00, plus #186-2's 90s one-shot run on a brand-new profile. Both are
// gone (#275): a scheduled task the user never asked for is noise, and a guide job
// is not a persona. What a fresh bot SHOULD do is say hello — in its own voice, in
// the user's language — so the first screen of a brand-new bot is not an empty box.
//
// The contract (product decision, Option B):
//   · only for custom bots (`default` is the pre-#249 install's only bot and is
//     never "newly created" by a user action);
//   · only when the bot's main chat `main_<botId>` holds NO transcript yet — a bot
//     that already talked must never receive an unsolicited greeting on top;
//   · at most ONE model call (the same non-tool one-shot seam every other
//     `completeSimple` caller uses), hard-capped at 15s;
//   · no model / a throw / a timeout / an empty answer ⇒ a short localized welcome
//     is written instead. Failing to greet is never an error and never surfaces;
//   · never throws, never blocks `bots:create`.
//
// Everything the selfcheck needs to drive this in plain node is injectable
// (`deps`), which is the same seam style `bots/hostMemoryCron.ts` and
// `ideas/ipc.ts` already use.

import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_BOT_ID, type BotRecord } from './types'
import { getBot } from './store'
import { mainChatId } from '../session/paths'
import { ensureSessionDir, resolveSessionAbsolutePath, resolveSessionCwd } from '../session/store'
import { LEGACY_TRANSCRIPTS_DIR, TRANSCRIPTS_DIR, ensureTranscriptDir } from '../session/sessionLayout'

/** Hard cap on the single completion call. A greeting is never worth a stall. */
export const FIRST_GREETING_TIMEOUT_MS = 15_000
/** Stored text cap: a "2–3 sentence" greeting that rambles gets cut, not rejected. */
export const FIRST_GREETING_MAX_CHARS = 600
/**
 * The `provider`/`model` stamped on the stored message. The greeting is written by
 * the APP (or by a one-shot call whose ids the seam does not return), so inventing
 * the user's real model id here would be a lie in the transcript. Nothing renders
 * these two fields; they exist because pi's assistant shape requires them.
 */
export const FIRST_GREETING_PROVIDER = 'fatiao-app'
export const FIRST_GREETING_MODEL = 'bot-greeting'

/** One-shot completion, reduced to what a greeting needs (one system + one user turn). */
export type GreetingComplete = (systemPrompt: string, userMessage: string) => Promise<{ text?: string } | null>

export interface FirstGreetingDeps {
  /** The completion itself (production: resolved lazily inside). null = no model. */
  complete?: GreetingComplete | null
  /** Session notification (the host's normal `session:changed` broadcast). */
  notify?: (sessionId: string) => void
  /** UI locale of this install (`<dataRoot>/ui-locale` in production). */
  locale?: (dataRoot: string) => string
  now?: () => number
  /** Overrides the 15s cap (selfcheck only). */
  timeoutMs?: number
}

export type FirstGreetingResult =
  | { written: true; sessionId: string; source: 'model' | 'fallback'; chars: number }
  | { written: false; reason: FirstGreetingSkip }

/** Why no greeting was written. Enumerated so a log line is a fact, not a guess. */
export type FirstGreetingSkip =
  | 'default-bot'
  | 'bot-gone'
  | 'has-messages'
  /** Same bot asked twice while the first call is still in flight. */
  | 'in-flight'
  /** Session store not initialized (host still booting). */
  | 'no-session-store'
  /** The transcript write itself failed (disk full / jail). */
  | 'write-failed'

type GreetingLocale = 'zh' | 'zh-hant' | 'en' | 'ja' | 'ko' | 'ar' | 'es' | 'ru' | 'vi'

/** The localized welcome written when the model is unavailable or unusable. */
const FALLBACK_GREETING: Record<GreetingLocale, (name: string) => string> = {
  zh: (name) => `你好，我是${name}。有什么想做的，直接告诉我就行。`,
  'zh-hant': (name) => `你好，我是${name}。有什麼想做的，直接告訴我就好。`,
  en: (name) => `Hi, I'm ${name}. Tell me what you'd like to get done and I'll take it from there.`,
  ja: (name) => `こんにちは、${name}です。やりたいことがあれば、そのまま伝えてください。`,
  ko: (name) => `안녕하세요, 저는 ${name}입니다. 하고 싶은 일이 있으면 편하게 말씀해 주세요.`,
  ar: (name) => `مرحبًا، أنا ${name}. أخبرني بما تريد إنجازه وسأتولى الباقي.`,
  es: (name) => `Hola, soy ${name}. Dime qué quieres hacer y me encargo de ello.`,
  ru: (name) => `Привет, я ${name}. Расскажите, что нужно сделать, и я всё возьму на себя.`,
  vi: (name) => `Xin chào, tôi là ${name}. Hãy cho tôi biết bạn muốn làm gì và tôi sẽ lo phần còn lại.`,
}

/** Normalize a BCP-47-ish tag to one of the 9 shipped desktop locales. */
export function normalizeGreetingLocale(locale: string): GreetingLocale {
  const tag = typeof locale === 'string' ? locale.trim().toLowerCase().replace(/_/g, '-') : ''
  if (!tag) return 'en'
  if (
    tag === 'zh-hant' ||
    tag.startsWith('zh-hant-') ||
    tag === 'zh-tw' ||
    tag.startsWith('zh-tw-') ||
    tag === 'zh-hk' ||
    tag.startsWith('zh-hk-') ||
    tag === 'zh-mo' ||
    tag.startsWith('zh-mo-')
  ) {
    return 'zh-hant'
  }
  const base = tag.split('-')[0]
  if (base === 'zh') return 'zh'
  switch (base) {
    case 'ja':
      return 'ja'
    case 'ko':
      return 'ko'
    case 'ar':
      return 'ar'
    case 'es':
      return 'es'
    case 'ru':
      return 'ru'
    case 'vi':
      return 'vi'
    case 'en':
      return 'en'
    default:
      return 'en'
  }
}

/** Localized fallback greeting for the install's UI locale. */
export function fallbackGreeting(locale: string, botName: string): string {
  const lang = normalizeGreetingLocale(locale)
  return FALLBACK_GREETING[lang](botName)
}

/** UI locale: `<dataRoot>/ui-locale` wins over the env mirror (same order as the tray). */
export function readUiLocale(dataRoot: string): string {
  try {
    const fromFile = readFileSync(join(dataRoot, 'ui-locale'), 'utf8').trim()
    if (fromFile) return fromFile
  } catch {
    /* no file yet — fall through */
  }
  const fromEnv = process.env['FATIAO_UI_LOCALE']?.trim()
  return fromEnv || 'zh'
}

/** The one-shot prompt. Non-tool, single turn: the seam fuses this into one user message. */
export function greetingPrompt(bot: BotRecord, locale: string): { system: string; user: string } {
  return {
    system: [
      'You are the voice of an AI assistant that has just been created inside a desktop app.',
      'Write the FIRST message the user will ever see from you: two or three short sentences, in character,',
      'introducing yourself by name and inviting the user to start.',
      'Rules: no markdown, no headings, no emoji, no bullet points; never mention models, prompts,',
      'schedules or plugins, and never say that you are an AI writing a greeting;',
      'do not invent features the app does not have. Reply with the greeting text only.',
    ].join(' '),
    user: [
      `Name: ${bot.name}`,
      bot.soul ? `Persona: ${bot.soul}` : 'Persona: (none given — be warm and plain)',
      `UI language: ${locale}. Write the greeting in that language.`,
    ].join('\n'),
  }
}

/**
 * Normalize model output: trim, drop wrapping quotes/code fences, cap the length.
 * Returns '' when nothing usable came back (⇒ fallback).
 */
export function cleanGreetingText(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  let text = raw.trim()
  if (!text) return ''
  // A model that answers inside a fenced block is common; the fences are not speech.
  const fenced = /^```[a-zA-Z]*\s*\n([\s\S]*?)\n?```$/.exec(text)
  if (fenced) text = fenced[1]!.trim()
  if (text.length > 1 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith('“') && text.endsWith('”')))) {
    text = text.slice(1, -1).trim()
  }
  if (!text) return ''
  return text.length > FIRST_GREETING_MAX_CHARS ? `${text.slice(0, FIRST_GREETING_MAX_CHARS).trim()}…` : text
}

/** True when `<sessionDir>/transcripts` (or the legacy dir) already holds a jsonl. */
function hasTranscript(sessionDirAbs: string | null): boolean {
  if (!sessionDirAbs) return false
  for (const dir of [TRANSCRIPTS_DIR, LEGACY_TRANSCRIPTS_DIR]) {
    try {
      if (readdirSync(join(sessionDirAbs, dir)).some((n) => n.endsWith('.jsonl'))) return true
    } catch {
      /* missing dir ⇒ nothing there */
    }
  }
  return false
}

/** Bots whose greeting is being written right now (double-create / re-entry guard). */
const inFlight = new Set<string>()

// ── Injectables (production defaults; selfcheck swaps them) ─────────────────
async function realComplete(defaultModel: BotRecord['defaultModel']): Promise<GreetingComplete | null> {
  try {
    const mod = await import('../agent/refineOnceLlm')
    // #275: greet with the BOT's own model when it has one; otherwise the seam's
    // usual "current model" resolution (byte-identical zero-arg path).
    const complete = await mod.makeRefineCompleteSimple(defaultModel ?? null)
    if (!complete) return null
    return async (system, user) => complete(system, [user])
  } catch {
    return null
  }
}
function realNotify(sessionId: string): void {
  // Already loaded at boot (registerSessionIpc); a dynamic import keeps this file
  // importable from plain node, where `electron` does not exist.
  void import('../sessionIpc')
    // #275: `transcriptUpdated` is what makes the greeting appear LIVE. The renderer
    // already rehydrated `main_<botId>` while it was empty, so a plain broadcast
    // only refreshed the row — the transcript stayed invisible until a restart.
    .then((m) => m.broadcastSessionChanged(sessionId, false, { transcriptUpdated: true }))
    .catch(() => {
      /* the greeting is on disk either way; a missed broadcast is not fatal */
    })
}

const defaults: Required<Omit<FirstGreetingDeps, 'timeoutMs' | 'complete'>> = {
  notify: realNotify,
  locale: readUiLocale,
  now: () => Date.now(),
}

/** Races the completion against the cap; a timeout rejects, the caller falls back. */
async function completeWithTimeout(
  complete: GreetingComplete,
  system: string,
  user: string,
  timeoutMs: number,
): Promise<{ text?: string } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      complete(system, user),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('first-greeting timeout')), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Write the greeting into `main_<botId>`. `SessionManager.create` + `appendMessage`
 * is exactly what the agent itself writes (see `idleCompactionE2e`): never a
 * hand-rolled JSONL line.
 */
async function writeGreeting(
  dataRoot: string,
  botId: string,
  text: string,
  at: number,
): Promise<{ ok: true; sessionId: string } | { ok: false; reason: FirstGreetingSkip }> {
  let sessionId: string
  try {
    // No `firstMessage`: a main chat keeps its own name (its title is the bot).
    sessionId = mainChatId(botId)
    ensureSessionDir(sessionId)
  } catch {
    return { ok: false, reason: 'no-session-store' }
  }
  try {
    const abs = resolveSessionAbsolutePath(sessionId)
    const cwd = resolveSessionCwd(sessionId, dataRoot)
    const transcriptDir = ensureTranscriptDir(abs ?? cwd)
    // Lazy: keeps this module loadable in plain node; pi is only needed here.
    const pi = await loadPiSessionManager()
    const mgr = pi.SessionManager.create(cwd, transcriptDir)
    mgr.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text }],
      api: 'openai-completions',
      provider: FIRST_GREETING_PROVIDER,
      model: FIRST_GREETING_MODEL,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
      stopReason: 'stop',
      timestamp: at,
    } as never)
    return { ok: true, sessionId }
  } catch {
    return { ok: false, reason: 'write-failed' }
  }
}

/**
 * Send the one greeting a newly created bot gets. Never throws.
 *
 * The guards come BEFORE any disk write and before the model call, so a skip costs
 * nothing: `default` bots, bots that already talked, and a re-entrant call all
 * return without touching the store.
 */
export async function sendBotFirstGreeting(
  dataRoot: string,
  bot: Pick<BotRecord, 'id' | 'name' | 'soul' | 'defaultModel'> | null | undefined,
  deps: FirstGreetingDeps = {},
): Promise<FirstGreetingResult> {
  const botId = typeof bot?.id === 'string' ? bot.id : ''
  if (!botId || botId === DEFAULT_BOT_ID) return { written: false, reason: 'default-bot' }
  if (inFlight.has(botId)) return { written: false, reason: 'in-flight' }
  inFlight.add(botId)
  try {
    const resolve = { ...defaults, ...deps } as typeof defaults & { timeoutMs?: number; complete?: GreetingComplete | null }
    const sessionId = (() => {
      try {
        return mainChatId(botId)
      } catch {
        return '' // unsafe id ⇒ same skip as a bot that is not there
      }
    })()
    if (!sessionId) return { written: false, reason: 'bot-gone' }
    // Already greeted (or the user already talked to it): never stack a hello on top.
    if (hasTranscript(safeResolveSessionAbs(sessionId))) return { written: false, reason: 'has-messages' }

    const locale = resolve.locale(dataRoot)
    let text = ''
    let source: 'model' | 'fallback' = 'fallback'
    try {
      // The injection wins; otherwise the real one-shot seam (null = no model).
      const complete =
        resolve.complete !== undefined ? resolve.complete : await realComplete(bot?.defaultModel)
      if (complete) {
        const prompt = greetingPrompt({ ...bot, id: botId } as BotRecord, locale)
        const answer = await completeWithTimeout(
          complete,
          prompt.system,
          prompt.user,
          resolve.timeoutMs ?? FIRST_GREETING_TIMEOUT_MS,
        )
        const cleaned = cleanGreetingText(answer?.text)
        if (cleaned) {
          text = cleaned
          source = 'model'
        }
      }
    } catch {
      /* no model / throw / timeout ⇒ the localized welcome below */
    }
    if (!text) text = fallbackGreeting(locale, bot!.name || botId)
    // The bot may have been deleted while the model was thinking: writing now would
    // resurrect a tombstoned `main_<botId>` folder for a bot that no longer exists.
    let stillThere: boolean
    try {
      stillThere = !!getBot(dataRoot, botId)
    } catch {
      stillThere = false
    }
    if (!stillThere) return { written: false, reason: 'bot-gone' }

    const written = await writeGreeting(dataRoot, botId, text, resolve.now())
    if (!written.ok) return { written: false, reason: written.reason }
    try {
      resolve.notify(written.sessionId)
    } catch {
      /* a missed notification never undoes a stored greeting */
    }
    return { written: true, sessionId: written.sessionId, source, chars: text.length }
  } catch {
    // Absolute last resort: `sendBotFirstGreeting` is fire-and-forget from IPC.
    return { written: false, reason: 'write-failed' }
  } finally {
    inFlight.delete(botId)
  }
}

/** `resolveSessionAbsolutePath` throws on an uninitialized store; null is the answer. */
function safeResolveSessionAbs(sessionId: string): string | null {
  try {
    return resolveSessionAbsolutePath(sessionId)
  } catch {
    return null
  }
}
