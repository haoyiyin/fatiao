// onboarding.js — the one-question-per-turn step machine (v9).
//
// Creating an agent is: the page pairs the channel → the agent is created →
// `agentOnboardStart` marks it pending. Nothing here talks to a channel and
// nothing here sends anything: NO CHANNEL EVER SENDS THE FIRST MESSAGE. The
// questions are asked ONE AT A TIME, one per turn, by the run appendix
// (pi-extension.js) of the agent's own channel conversation.
//
// v9 copy rule: NOTHING the user can read says how many questions are left
// (no 一共三件 / three quick questions / 1/3 / 2/3 / 3/3). Every question ends
// with the same three-answer-shapes sentence. Steps 1 and 3 keep their numbered
// options; step 2 (身份 / identity) has NO pack table — the appendix tells the
// model to invent 3-4 concrete options for THIS agent and to POLISH the answer
// into a short identity before storing it.
//
//   data/onboarding.json    { [agentId]: { step, answered, done, … } }
//
// The file is written by the main seat and read from BOTH seats (inproc +
// sandbox worker) exactly like agents.json, so every write is atomic (tmp +
// rename) and the file is the single source of truth — no module cache.
//
// Record shape (frozen):
//   { agentId, channel, locale, startedAt,
//     step: 'name' | 'persona' | 'reuse' | '',      // current unanswered step
//     answered: { name, persona, reuse },           // bool per step
//     done, doneAt }
//
// `step` is derived from `answered` (first unanswered), never trusted from
// disk. Pending = not `done` and younger than ONBOARDING_TTL_MS. The
// agent-update tool calls `markOnboardingSteps` once per answer — an empty
// persona still counts — and the record goes `done` after the third. `clear`
// (agent removal) deletes the record outright.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** After this the agent keeps its defaults; the questions are dead. */
export const ONBOARDING_TTL_MS = 24 * 60 * 60 * 1000
/** Hard cap on remembered records (≤ MAX_AGENTS live ones; removed ones are cleared). */
export const ONBOARDING_MAX_RECORDS = 100

/** The three steps, in the ONLY order they are asked. */
export const ONBOARDING_STEPS = Object.freeze(['name', 'persona', 'reuse'])

// The guided answers: the ONE place the numbered options live. The question
// text, the appendix's digit→value mapping, the selfchecks and any UI text all
// read this table, so they cannot drift apart. Each option is either a WRITE
// (field + resolved value; `value` may depend on the ctx, e.g. the default
// name) or a WAIT (`wait: true` — the user describes it in the next message, so
// the digit turn must not call agent-update at all).
//
// Step 2 (persona / 身份) is deliberately ABSENT: v9 has no fixed identity list —
// the model invents the options for this agent (see PERSONA_ASK below).
const OPTIONS = {
  zh: {
    name: [
      { label: (c) => (c.name ? `用默认名「${c.name}」(推荐)` : '用默认名（保持现在的名字）'), field: 'name', value: (c) => c.name },
      { label: () => '阿发', field: 'name', value: () => '阿发' },
      { label: () => '小灵', field: 'name', value: () => '小灵' },
      { label: () => '自己起一个', field: 'name', wait: true },
    ],
    persona: [],
    reuse: [
      { label: () => '复用全局技能（推荐）—— 整个应用的技能它都能用', field: 'reuseFatiaoSkills', value: () => true },
      { label: () => '只用自己—— 只读它自己的技能目录', field: 'reuseFatiaoSkills', value: () => false },
    ],
  },
  en: {
    name: [
      { label: (c) => (c.name ? `Use the default name “${c.name}” (recommended)` : 'Use the default name (keep the current one)'), field: 'name', value: (c) => c.name },
      { label: () => 'Afa', field: 'name', value: () => 'Afa' },
      { label: () => 'Xiaoling', field: 'name', value: () => 'Xiaoling' },
      { label: () => 'Pick my own', field: 'name', wait: true },
    ],
    persona: [],
    reuse: [
      { label: () => 'Reuse global skills (recommended) — it can use the whole app’s skills', field: 'reuseFatiaoSkills', value: () => true },
      { label: () => 'Just its own — only its own skill directory', field: 'reuseFatiaoSkills', value: () => false },
    ],
  },
}

// User-facing question stems. NO counting anywhere (v9): the user must never
// read how many questions are left, so the old `1/3` prefixes are gone.
const STEMS = {
  zh: {
    name: '想给我起什么名字？',
    persona: '我主要是干嘛用的（身份：我是什么、覆盖什么、怎么说话）？',
    reuse: '要不要用整个应用的技能？',
  },
  en: {
    name: 'What should my name be?',
    persona: 'What am I for? (my identity: what I am, what I cover, how I speak)',
    reuse: 'Should I use the whole app’s skills?',
  },
}

/** Every question ENDS here: the three answer shapes, spelled out. */
export const ANSWER_SHAPES = {
  zh: '回序号、回选项原文，或者用自己的话说都行。',
  en: 'Reply with a number, copy an option, or just say it in your own words.',
}

/**
 * Step 2 has no pack list: the appendix tells the MODEL to invent 3-4 concrete
 * options for THIS agent (its name / channel are already known) and to keep the
 * "describe it myself" escape hatch last. A digit is resolved against the
 * options the model itself listed, never against a table shipped here.
 */
const PERSONA_ASK = {
  zh: (facts) =>
    `这一题没有固定选项，不要照抄：按它已知的信息${facts ? `（${facts}）` : ''}现编 3-4 个具体、可信的候选，每个一行、要短，最后一行固定是「自己描述」。\n然后问用户：${STEMS.zh.persona}`,
  en: (facts) =>
    `This question has no fixed list — do not copy one: using what you already know about this agent${facts ? ` (${facts})` : ''}, invent 3-4 concrete, plausible options, one short line each, and keep the “describe it myself” escape hatch LAST.\nThen ask the user: ${STEMS.en.persona}`,
}

/**
 * What the model does with the identity answer (v9): resolve it against the
 * options IT listed, then POLISH it into a 1-2 sentence identity (what it is,
 * what it covers, how it speaks — tone and length) before storing. Never a
 * pack table.
 */
const PERSONA_RESOLUTION = {
  zh: [
    '这一题没有固定序号表：用户回的数字 = 你上一轮列给用户的第几个候选；回选项原文或自己描述，也照这个意思办。',
    '如果用户这一轮已经回了（数字 / 选项原文 / 自己的话），不要再问一遍，直接解析。',
    '选了「自己描述」却还没说内容时，这一轮不要调用 agent-update，请他把描述说出来；说完了再写。',
    '写之前先润色：一到两句身份描述——它是什么、覆盖什么、怎么说话（语气和长度），用用户的语言写，然后用 agent-update 存进 persona。用户明确说不想设时传 persona=""，这也算答过。',
  ],
  en: [
    'There is no fixed digit table for this question: a number = the Nth option YOU listed for the user last turn; an option text or a free description means the same thing.',
    'If the user already answered this turn (number / option text / their own words), do not ask again — resolve it.',
    'If they picked “describe it myself” without saying anything yet, do NOT call agent-update this turn; ask them to describe it and write it next turn.',
    'Before storing, POLISH it into a one-or-two-sentence identity — what it is, what it covers, how it speaks (tone and length) — in the user’s language, then store it as persona via agent-update. If they explicitly do not want one, send persona="" — that still counts as answered.',
  ],
}

const GREETINGS = {
  zh: '你好，我是你的新智能体。我会一次问你一件事，先从这个开始：',
  en: 'Hi, I’m your new agent. I’ll ask you one thing at a time, starting here:',
}

function str(v) {
  return typeof v === 'string' ? v : ''
}

const stepOf = (step) => (ONBOARDING_STEPS.includes(step) ? step : 'name')
const ctxOf = (ctx) => (ctx && typeof ctx === 'object' ? ctx : {})
const optionsOf = (lang, step, ctx) => (OPTIONS[lang] || OPTIONS.zh)[stepOf(step)]

/** 'zh' | 'en' from any locale string (empty → zh, the pack's default). */
export function onboardLocale(raw) {
  const value = str(raw).trim().toLowerCase()
  if (!value) return 'zh'
  return value.startsWith('zh') ? 'zh' : 'en'
}

/** The numbered option lines of one step: `1. …`, `2. …` (ctx.name = default name). */
export function stepOptionLines(locale, step, ctx) {
  const c = ctxOf(ctx)
  return optionsOf(onboardLocale(locale), step, c).map((o, i) => `${i + 1}. ${o.label(c)}`)
}

/**
 * What the model must WRITE for each digit — never the digit itself. One line
 * per option; a `wait` option says explicitly not to call agent-update on this
 * turn. There is deliberately no line for an index outside the list: an
 * out-of-range digit has no mapping and the appendix tells the model to re-ask.
 * Step 2 has no table at all: it returns the persona instructions (resolve the
 * digit against the options the model listed, then polish + store).
 */
export function stepResolutionLines(locale, step, ctx) {
  const lang = onboardLocale(locale)
  const c = ctxOf(ctx)
  if (stepOf(step) === 'persona') return [...PERSONA_RESOLUTION[lang]]
  return optionsOf(lang, step, c).map((o, i) => {
    const n = i + 1
    if (o.wait) {
      return lang === 'zh'
        ? `${n} → 不要调用 agent-update；等用户下一轮把内容发来再写入`
        : `${n} → do not call agent-update yet; wait for the user’s next message`
    }
    const value = o.value(c)
    if (typeof value === 'boolean') return `${n} → ${o.field} = ${value}`
    const text = str(value).trim()
    if (!text) {
      return lang === 'zh' ? `${n} → 不要传 ${o.field}（保持现在的值）` : `${n} → do not send ${o.field} (keep the current value)`
    }
    return `${n} → ${o.field} = "${text}"`
  })
}

/**
 * The question of one step: the stem (+ its numbered option list for steps 1
 * and 3; step 2 gets the model-facing instruction to invent its own options),
 * always ending with the three answer shapes.
 */
export function stepQuestion(locale, step, ctx) {
  const lang = onboardLocale(locale)
  const s = stepOf(step)
  const c = ctxOf(ctx)
  const facts = [str(c.name).trim() && `名字「${str(c.name).trim()}」`, str(c.channel).trim() && `来自「${str(c.channel).trim()}」`]
    .filter(Boolean)
    .join('、')
  const body = s === 'persona' ? [PERSONA_ASK[lang](facts)] : [STEMS[lang][s], ...stepOptionLines(lang, s, c)]
  return [...body, ANSWER_SHAPES[lang]].join('\n')
}

/** The opening line of the conversation: a short greeting + question 1 only. */
export function guidanceText(locale, ctx) {
  const lang = onboardLocale(locale)
  return `${GREETINGS[lang]}\n${stepQuestion(lang, 'name', ctx)}`
}

export function onboardingFile(dataDir) {
  return join(String(dataDir), 'onboarding.json')
}

function readDoc(dataDir) {
  try {
    const file = onboardingFile(dataDir)
    const raw = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
    const records = raw && typeof raw.records === 'object' && !Array.isArray(raw.records) ? raw.records : {}
    return { version: 1, records }
  } catch {
    return { version: 1, records: {} }
  }
}

function normalizeRecord(raw, agentId) {
  const r = raw && typeof raw === 'object' ? raw : {}
  const answeredRaw = r.answered && typeof r.answered === 'object' ? r.answered : {}
  const answered = {
    name: answeredRaw.name === true,
    persona: answeredRaw.persona === true,
    reuse: answeredRaw.reuse === true,
  }
  const done = r.done === true || ONBOARDING_STEPS.every((s) => answered[s])
  return {
    agentId: str(r.agentId) || agentId,
    channel: str(r.channel),
    locale: onboardLocale(r.locale),
    startedAt: Number(r.startedAt) || 0,
    // Derived: the first step the user has not answered ('' once done).
    step: done ? '' : ONBOARDING_STEPS.find((s) => !answered[s]) || '',
    answered,
    done,
    doneAt: Number(r.doneAt) || 0,
  }
}

function writeDoc(dataDir, doc) {
  const file = onboardingFile(dataDir)
  let entries = Object.entries(doc.records || {}).map(([id, rec]) => [id, normalizeRecord(rec, id)])
  if (entries.length > ONBOARDING_MAX_RECORDS) {
    entries.sort((a, b) => (Number(b[1].startedAt) || 0) - (Number(a[1].startedAt) || 0))
    entries = entries.slice(0, ONBOARDING_MAX_RECORDS)
  }
  const records = Object.fromEntries(entries)
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify({ version: 1, records }, null, 2), 'utf8')
  renameSync(tmp, file)
  return records
}

/** The raw record of one agent (any state), or null. */
export function readOnboardingFor(dataDir, agentId) {
  const id = str(agentId)
  if (!id) return null
  const rec = readDoc(dataDir).records[id]
  return rec ? normalizeRecord(rec, id) : null
}

/** Pending = not done + not expired + not older than the TTL. */
export function isOnboardingPending(record, now = Date.now()) {
  if (!record || record.done === true) return false
  const startedAt = Number(record.startedAt) || 0
  if (startedAt <= 0) return false
  return Number(now) - startedAt < ONBOARDING_TTL_MS
}

/** Pending-only lookup: expired / answered / unknown all return null. */
export function pendingFor(dataDir, agentId, now = Date.now()) {
  const rec = readOnboardingFor(dataDir, agentId)
  return isOnboardingPending(rec, now) ? rec : null
}

/** (Re)starts a fresh record: all three steps unanswered, step 1 current. */
export function startOnboarding(dataDir, { agentId, channel, locale, now = Date.now() } = {}) {
  const id = str(agentId)
  if (!id) throw new Error('onboarding: agentId required')
  const doc = readDoc(dataDir)
  doc.records[id] = normalizeRecord(
    {
      agentId: id,
      channel: str(channel),
      locale: onboardLocale(locale),
      startedAt: Number(now) || Date.now(),
      answered: {},
      done: false,
    },
    id,
  )
  writeDoc(dataDir, doc)
  return doc.records[id]
}

/**
 * Marks the given steps answered (agent-update ran with those fields present),
 * then recomputes `step`/`done`. An empty persona still counted as answered —
 * the caller decides by FIELD PRESENCE, not by value. No record → null.
 */
export function markOnboardingSteps(dataDir, agentId, steps, now = Date.now()) {
  const id = str(agentId)
  const rec = readOnboardingFor(dataDir, id)
  if (!rec) return null
  const answered = { ...rec.answered }
  for (const step of Array.isArray(steps) ? steps : []) {
    if (ONBOARDING_STEPS.includes(step)) answered[step] = true
  }
  const done = ONBOARDING_STEPS.every((s) => answered[s])
  const doc = readDoc(dataDir)
  doc.records[id] = normalizeRecord(
    {
      ...rec,
      answered,
      done,
      doneAt: done ? Number(now) || Date.now() : 0,
    },
    id,
  )
  writeDoc(dataDir, doc)
  return doc.records[id]
}

/** Deletes the record (agent removal must not leave a pending row behind). */
export function clearOnboarding(dataDir, agentId) {
  const id = str(agentId)
  if (!id) return false
  const doc = readDoc(dataDir)
  if (!(id in doc.records)) return false
  delete doc.records[id]
  writeDoc(dataDir, doc)
  return true
}
