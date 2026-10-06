// onboarding.selfcheck.mjs — v8 guided step machine (offline, temp dirs).
//
// Covers: locale + the one-question-per-step texts (each with its numbered
// options; step 3 asks 全局技能), the digit→value mapping the model must
// resolve through (a digit never gets recorded as such; option 4 waits), the
// record shape {step, answered, done}, the pending rules (done / 24h expiry /
// unknown agent), the atomic store, and the v7 rule that NO channel can be
// asked to send anything proactively (source guard).
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { hasEmojiGlyph } from './emojiVoiceRule.mjs'

import {
  ANSWER_SHAPES,
  ONBOARDING_STEPS,
  ONBOARDING_TTL_MS,
  clearOnboarding,
  guidanceText,
  isOnboardingPending,
  markOnboardingSteps,
  onboardLocale,
  onboardingFile,
  pendingFor,
  readOnboardingFor,
  startOnboarding,
  stepOptionLines,
  stepQuestion,
  stepResolutionLines,
} from './onboarding.js'

let pass = 0
let fail = 0
async function check(name, fn) {
  try {
    await fn()
    pass++
  console.log('ok -', name)
  } catch (e) {
    fail++
    console.error('FAIL -', name + ':', e && e.message ? e.message : e)
  }
}

const AGENT_NAME = '飞书 agent'

const here = dirname(fileURLToPath(import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'fatiao-agentbot-onboard-'))

await check('locale normalization + one question per turn: numbered options only on steps 1/3, no counting anywhere', () => {
  assert.equal(onboardLocale(''), 'zh')
  assert.equal(onboardLocale(undefined), 'zh')
  assert.equal(onboardLocale('zh-CN'), 'zh')
  assert.equal(onboardLocale('en-US'), 'en')
  assert.equal(onboardLocale('ja'), 'en')
  assert.deepEqual([...ONBOARDING_STEPS], ['name', 'persona', 'reuse'])
  const zh1 = stepQuestion('zh-CN', 'name', { name: AGENT_NAME })
  const zh2 = stepQuestion('zh-CN', 'persona', { name: AGENT_NAME, channel: 'feishu' })
  const zh3 = stepQuestion('zh-CN', 'reuse')
  assert.ok(zh1.includes('名字'), 'q1 asks the name')
  assert.ok(zh2.includes('身份'), 'q2 asks the identity (身份)')
  assert.ok(!zh2.includes('人设'), 'the old 人设 wording is gone')
  assert.ok(zh3.includes('全局技能'), 'q3 says 全局技能')
  assert.ok(!zh3.includes('发条技能'), 'q3 never says 发条技能')
  // Steps 1 and 3 carry their short numbered list (the guided options).
  assert.deepEqual(
    stepOptionLines('zh', 'name', { name: AGENT_NAME }),
    [`1. 用默认名「${AGENT_NAME}」(推荐)`, '2. 阿发', '3. 小灵', '4. 自己起一个'],
    'q1 options changed',
  )
  assert.deepEqual(stepOptionLines('zh', 'reuse'), ['1. 复用全局技能（推荐）—— 整个应用的技能它都能用', '2. 只用自己—— 只读它自己的技能目录'], 'q3 options changed')
  assert.ok(zh1.includes('1. 用默认名') && zh1.includes('4. 自己起一个'), 'q1 lists all four options')
  assert.ok(zh3.includes('1. 复用全局技能') && zh3.includes('2. 只用自己'), 'q3 lists both options')
  // Step 2 carries NO pack list: the model invents the options for THIS agent
  // (using the facts it already has) and keeps the escape hatch last.
  assert.deepEqual(stepOptionLines('zh', 'persona'), [], 'step 2 must have no fixed option list')
  assert.ok(!/^\d\. /m.test(zh2), 'q2 must not print numbered options')
  assert.ok(zh2.includes('现编 3-4 个'), 'q2 tells the model to invent 3-4 concrete options')
  assert.ok(zh2.includes('自己描述'), 'q2 keeps the “describe it myself” escape hatch')
  assert.ok(zh2.includes(`名字「${AGENT_NAME}」`) && zh2.includes('来自「feishu」'), 'q2 can use the agent facts it knows')
  // Every question ENDS by spelling out the three answer shapes.
  for (const [label, q] of [['q1', zh1], ['q2', zh2], ['q3', zh3]]) {
    assert.ok(q.trimEnd().endsWith(ANSWER_SHAPES.zh), `${label} must end with the three answer shapes`)
  }
  assert.ok(ANSWER_SHAPES.zh.includes('回序号') && ANSWER_SHAPES.zh.includes('选项原文') && ANSWER_SHAPES.zh.includes('用自己的话'), 'all three answer shapes are named')
  const en3 = stepQuestion('en', 'reuse')
  assert.ok(en3.includes('global skills'), 'q3 (en) says global skills')
  assert.ok(!en3.includes('Fatiao skills'), 'q3 (en) never says Fatiao skills')
  assert.ok(stepQuestion('en', 'name', { name: 'Feishu agent' }).includes('Use the default name “Feishu agent”'), 'q1 (en) names the default')
  assert.ok(stepQuestion('en', 'persona').includes('invent 3-4'), 'q2 (en) tells the model to invent the options')
  assert.ok(stepQuestion('en', 'persona').trimEnd().endsWith(ANSWER_SHAPES.en), 'q2 (en) ends with the answer shapes')
  // The opening line is a greeting + question 1 ONLY — never the other two, and
  // NOTHING the user can read counts the remaining questions (v9).
  const open = guidanceText('zh-CN', { name: AGENT_NAME })
  assert.ok(open.includes(zh1), 'guidance carries q1')
  assert.ok(!open.includes(zh2) && !open.includes(zh3), 'guidance stops after q1')
  for (const [label, text] of [['greeting', open], ['q1', zh1], ['q2', zh2], ['q3', zh3], ['q1 en', stepQuestion('en', 'name')]]) {
    assert.ok(!/(\d\/3)|三件|三件事|three quick questions|three questions/.test(text), `${label} must not count the questions: ${text}`)
  }
  assert.ok(guidanceText('en').includes(stepQuestion('en', 'name')), 'guidance (en) carries q1')
})

await check('digits resolve to the VALUE the model must record — never the digit itself', () => {
  const nameMap = stepResolutionLines('zh', 'name', { name: AGENT_NAME })
  assert.equal(nameMap.length, 4, 'one mapping line per option')
  assert.equal(nameMap[0], `1 → name = "${AGENT_NAME}"`, 'Q1-1 records the default name as-is')
  assert.ok(!nameMap[0].includes('用默认名'), 'the mapping is the value, not the label')
  assert.equal(nameMap[1], '2 → name = "阿发"', 'Q1-2 records 阿发')
  assert.equal(nameMap[2], '3 → name = "小灵"', 'Q1-3 records 小灵')
  assert.ok(nameMap[3].includes('不要调用 agent-update'), 'Q1-4 must not record anything on the digit turn')
  const reuseMap = stepResolutionLines('zh', 'reuse')
  assert.equal(reuseMap.length, 2, 'q3 has exactly two mappings')
  assert.equal(reuseMap[0], '1 → reuseFatiaoSkills = true', 'Q3-1 means reuse = true')
  assert.equal(reuseMap[1], '2 → reuseFatiaoSkills = false', 'Q3-2 means reuse = false')
  // Step 2 has NO pack digit table: the digit resolves against the options the
  // MODEL listed, and the answer is POLISHED into an identity before storing.
  const personaMap = stepResolutionLines('zh', 'persona')
  assert.ok(!personaMap.some((l) => /^\d+ →/.test(l)), 'step 2 must not ship a fixed digit table')
  assert.ok(personaMap.some((l) => l.includes('你上一轮列给用户的第几个候选')), 'a digit is resolved against the options the model listed')
  assert.ok(personaMap.some((l) => l.includes('润色')), 'the answer is polished before it is stored')
  assert.ok(personaMap.some((l) => l.includes('一到两句')), 'the polished identity is 1-2 sentences')
  assert.ok(personaMap.some((l) => l.includes('怎么说话')), 'the polish names tone/length')
  assert.ok(personaMap.some((l) => l.includes('persona=""')), 'an explicit empty answer still stores the empty string')
  assert.ok(personaMap.some((l) => l.includes('不要调用 agent-update')), 'the describe-it-myself turn waits for the description')
  const personaEn = stepResolutionLines('en', 'persona')
  assert.ok(personaEn.some((l) => l.includes('POLISH')), 'the polish instruction is localized (en)')
  assert.ok(personaEn.some((l) => l.includes('the Nth option YOU listed')), 'the digit mapping is localized (en)')
  // No mapping line exists for an index outside the option list: an
  // out-of-range digit has nothing to resolve to (the appendix re-asks).
  for (const [step, n] of [['name', 5], ['reuse', 3]]) {
    const lines = stepResolutionLines('zh', step, { name: AGENT_NAME })
    assert.equal(lines.length, stepOptionLines('zh', step, { name: AGENT_NAME }).length, `${step}: mapping length must equal the option count`)
    assert.ok(!lines.some((l) => l.startsWith(`${n} →`)), `${step}: digit ${n} must have no mapping`)
  }
  // An empty default name must not write a blank name.
  assert.ok(stepResolutionLines('zh', 'name', { name: '' })[0].includes('不要传 name'), 'empty default → keep the current name')
  // English mapping is localized but resolves the same fields.
  const en = stepResolutionLines('en', 'reuse')
  assert.equal(en[1], '2 → reuseFatiaoSkills = false', 'en Q3-2 resolves the same')
})

await check('the step machine: one answer per turn, done after the third', () => {
  const rec = startOnboarding(dir, { agentId: 'a1', channel: 'telegram', locale: 'zh-CN' })
  assert.deepEqual(rec.answered, { name: false, persona: false, reuse: false })
  assert.equal(rec.step, 'name', 'first step is the name')
  assert.equal(rec.done, false)
  assert.equal('askedAt' in rec, false, 'v7 records have no askedAt')
  assert.equal(pendingFor(dir, 'a1').step, 'name')
  // Answer 1: the name. One step per call — the next inbound asks step 2.
  const s2 = markOnboardingSteps(dir, 'a1', ['name'])
  assert.deepEqual(s2.answered, { name: true, persona: false, reuse: false })
  assert.equal(s2.step, 'persona')
  assert.equal(s2.done, false)
  assert.ok(pendingFor(dir, 'a1'), 'still pending while steps remain')
  // Answer 2: an EMPTY persona still counts as answered (field presence).
  const s3 = markOnboardingSteps(dir, 'a1', ['persona'])
  assert.deepEqual(s3.answered, { name: true, persona: true, reuse: false })
  assert.equal(s3.step, 'reuse')
  // Answer 3 → done, no appendix ever again.
  const done = markOnboardingSteps(dir, 'a1', ['reuse'])
  assert.equal(done.done, true)
  assert.equal(done.step, '')
  assert.equal(pendingFor(dir, 'a1'), null, 'answered = never pending again')
  assert.equal(readOnboardingFor(dir, 'a1').done, true, 'the record stays as a done marker')
  assert.equal(markOnboardingSteps(dir, 'ghost', ['name']), null, 'unknown agent → nothing to mark')
  assert.equal(pendingFor(dir, 'unknown'), null)
  assert.equal(readOnboardingFor(dir, 'unknown'), null)
})

await check('24h expiry: not pending, and a new start re-arms a fresh record', () => {
  const now = Date.now()
  const rec = { agentId: 'a2', channel: 'qq', locale: 'zh', startedAt: now, step: 'name', answered: {}, done: false }
  assert.equal(isOnboardingPending(rec, now + ONBOARDING_TTL_MS - 1), true)
  assert.equal(isOnboardingPending(rec, now + ONBOARDING_TTL_MS), false, 'exactly 24h = expired')
  assert.equal(isOnboardingPending({ ...rec, done: true }, now), false)
  assert.equal(isOnboardingPending({ ...rec, startedAt: 0 }, now), false, 'a record without startedAt is never pending')
  const dir2 = mkdtempSync(join(tmpdir(), 'fatiao-agentbot-onboard-exp-'))
  try {
    startOnboarding(dir2, { agentId: 'a2', channel: 'qq', locale: 'en', now: now - ONBOARDING_TTL_MS - 1000 })
    assert.equal(pendingFor(dir2, 'a2', now), null, 'an expired record is not pending')
    const fresh = startOnboarding(dir2, { agentId: 'a2', channel: 'qq', locale: 'en', now })
    assert.equal(fresh.step, 'name', 'a restart re-arms the questions at step 1')
    assert.deepEqual(fresh.answered, { name: false, persona: false, reuse: false })
  } finally {
    rmSync(dir2, { recursive: true, force: true })
  }
})

await check('clearOnboarding deletes the record (agent removal) and is idempotent', () => {
  assert.equal(clearOnboarding(dir, 'a1'), true)
  assert.equal(readOnboardingFor(dir, 'a1'), null)
  assert.equal(clearOnboarding(dir, 'a1'), false)
})

await check('the store is atomic + corrupt files read as empty', () => {
  assert.equal(existsSync(`${onboardingFile(dir)}.${process.pid}.tmp`), false, 'no tmp left behind')
  const doc = JSON.parse(readFileSync(onboardingFile(dir), 'utf8'))
  assert.equal(doc.version, 1)
  assert.equal(typeof doc.records, 'object')
  writeFileSync(onboardingFile(dir), '{not json')
  assert.equal(readOnboardingFor(dir, 'a1'), null)
  assert.equal(pendingFor(dir, 'a1'), null)
  startOnboarding(dir, { agentId: 'a9', channel: 'signal' })
  assert.equal(pendingFor(dir, 'a9').channel, 'signal', 'a corrupt file is rewritten, not fatal')
  assert.equal(pendingFor(dir, 'a9').step, 'name')
})

await check('v7: nothing in the pack can be asked to send the first message', () => {
  const banned = ['onboardingPeer', 'spoolChannelText', 'kickOutboxDrain', 'flushPendingOnboarding', 'markOnboardingAsked']
  const offenders = []
  const walk = (d) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, ent.name)
      if (ent.isDirectory()) {
        if (ent.name === 'ui' || ent.name === 'node_modules' || ent.name === 'data') continue
        walk(p)
        continue
      }
      if (!ent.name.endsWith('.js')) continue
      if (ent.name.endsWith('.selfcheck.mjs')) continue // the guard itself names them
      const text = readFileSync(p, 'utf8')
      for (const token of banned) {
        if (text.includes(token)) offenders.push(`${p.slice(here.length + 1)}: ${token}`)
      }
    }
  }
  walk(here)
  assert.deepEqual(offenders, [], 'no proactive-send machinery anywhere in the pack')
  // And no channel runtime may expose an onboarding hook.
  const channelsDir = join(here, 'channels')
  for (const ch of readdirSync(channelsDir, { withFileTypes: true })) {
    if (!ch.isDirectory()) continue
    const idx = join(channelsDir, ch.name, 'index.js')
    if (!existsSync(idx)) continue
    assert.ok(!readFileSync(idx, 'utf8').includes('onboardingPeer'), `${ch.name} must not expose onboardingPeer`)
  }
})

await check('v7: pack core reaches channels only through the registry (no new-name send path)', () => {
  // The token guard above catches the OLD names; this is the reachability lock:
  // creation / onboarding / prompt-assembly modules may only import
  // `./channels/registry.js`, never a channel's outbound / hooks / drain module.
  // A resurrected proactive DM under any new name still needs one of those, so
  // it cannot be wired from the pack core without tripping this.
  for (const rel of ['backend.js', 'onboarding.js', 'extension.js']) {
    const text = readFileSync(join(here, rel), 'utf8')
    const paths = [...text.matchAll(/['"]([^'"]*\.\/channels\/[^'"]+)['"]/g)].map((m) => m[1])
    const offenders = paths.filter((p) => p !== './channels/registry.js')
    assert.deepEqual(offenders, [], `${rel} may only reach channels through ./channels/registry.js`)
  }
})

await check('v8 copy: no emoji glyph survives in any pack string a user can receive', () => {
  // The v8 voice rule ("no emoji") applies to every string the pack can put in
  // front of a human (UI copy tables, channel notices, onboarding questions).
  //
  // Root cause of the former red (measured on this box, Node v22.22.0): the old
  // test used `\p{Extended_Pictographic}` alone, but that is the emoji-CAPABLE
  // set, not the emoji set. It is true for U+2610 ☐ BALLOT BOX
  // (EP=true, Emoji=false, Emoji_Presentation=false) — the checklist marker the
  // five channel hooks progress lines ship on purpose — so an EP-only test
  // red-lit content that has shipped in HEAD forever. A real emoji is a glyph
  // that is BOTH Extended_Pictographic AND Emoji: that keeps ⚠ U+26A0 and
  // ⚙ U+2699 red (both EP+Emoji, as the old comment intended) and keeps
  // 😀/🎉/✨ red (EP+Emoji+Emoji_Presentation), while ☐ passes.
  // Measured memberships here: ☐ EP=true Emoji=false; ✓ U+2713 / ✗ U+2717 /
  // · U+00B7 / … U+2026 all EP=false (never matched at all); ⚠/⚙/😀/🎉/✨ are
  // EP=true AND Emoji=true → still red.
  // The predicate (EP AND Emoji, minus the shipped non-emoji markers) and the
  // ☐ allowlist live in ./emojiVoiceRule.mjs, so this sweep and
  // ui/ui.selfcheck.mjs enforce ONE implementation — the two drifted once, and a
  // second copy is exactly what re-introduces the false red. Do not inline it.
  const lineHasEmoji = hasEmojiGlyph
  const offenders = []
  const walk = (d) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, ent.name)
      if (ent.isDirectory()) {
        if (ent.name === 'ui' || ent.name === 'node_modules' || ent.name === 'data') continue
        walk(p)
        continue
      }
      if (!/\.(js|json|md)$/.test(ent.name) || ent.name.endsWith('.selfcheck.mjs')) continue
      readFileSync(p, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (/^\s*(\/\/|\*|\/\*)/.test(line)) return // comments are not user-visible
          if (lineHasEmoji(line)) offenders.push(`${p.slice(here.length + 1)}:${i + 1}`)
        })
    }
  }
  walk(here)
  assert.deepEqual(offenders, [], 'emoji glyphs in user-reachable strings')
  // The write-only paths are still covered: the two lines that USED to carry an
  // emoji must keep their text and stay free of one.
  for (const rel of ['feishu', 'qq', 'signal', 'telegram', 'wechat']) {
    const inbound = readFileSync(join(here, 'channels', rel, 'inbound.js'), 'utf8')
    assert.ok(inbound.includes('处理失败，请稍后重试（'), `${rel}: the failure notice text changed`)
    assert.ok(!inbound.includes('⚠'), `${rel}: the failure notice must not carry an emoji`)
  }
})

await check('v7 copy: the old 发条技能 / external-app wording is gone from every non-UI file', () => {
  const banned = ['复用发条技能', '沿用发条技能', '发条自带', '通过外部应用联系它', '名字由模型']
  const offenders = []
  const walk = (d) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, ent.name)
      if (ent.isDirectory()) {
        if (ent.name === 'ui' || ent.name === 'node_modules' || ent.name === 'data') continue
        walk(p)
        continue
      }
      if (!/\.(js|json|md)$/.test(ent.name) || ent.name.endsWith('.selfcheck.mjs')) continue
      const text = readFileSync(p, 'utf8')
      for (const token of banned) {
        if (text.includes(token)) offenders.push(`${p.slice(here.length + 1)}: ${token}`)
      }
    }
  }
  walk(here)
  assert.deepEqual(offenders, [], 'v7 copy replaced everywhere (non-UI)')
})

await check('v9 copy: 人设 is gone from every user- or model-facing string (身份 / Identity instead)', () => {
  const onboardingTexts = [guidanceText('zh', { name: AGENT_NAME }), guidanceText('en', { name: AGENT_NAME })]
  for (const step of ONBOARDING_STEPS) {
    onboardingTexts.push(
      stepQuestion('zh', step, { name: AGENT_NAME, channel: 'wechat' }),
      stepQuestion('en', step, { name: AGENT_NAME, channel: 'wechat' }),
      ...stepResolutionLines('zh', step, { name: AGENT_NAME }),
      ...stepResolutionLines('en', step, { name: AGENT_NAME }),
    )
  }
  const ui = readFileSync(join(here, 'ui', 'client.js'), 'utf8')
  onboardingTexts.push(ui.slice(ui.indexOf('const COPY = {'), ui.indexOf('const copy = (')))
  const manifest = JSON.parse(readFileSync(join(here, 'plugin.json'), 'utf8'))
  onboardingTexts.push(manifest.description, manifest.descriptionEn)
  const tools = JSON.parse(readFileSync(join(here, 'tools.json'), 'utf8'))
  for (const tool of tools.tools) {
    onboardingTexts.push(tool.description)
    for (const prop of Object.values(tool.parameters?.properties || {})) onboardingTexts.push(prop.description || '')
  }
  for (const text of onboardingTexts) {
    assert.ok(!text.includes('人设'), `the old 人设 wording survives: ${text.slice(0, 80)}`)
    assert.ok(!/\bPersona\b/.test(text), `the human word Persona survives (English must say Identity): ${text.slice(0, 80)}`)
  }
  assert.ok(onboardingTexts.some((t) => t && t.includes('身份')), 'the identity wording is actually present')
})

await check('v9 copy: no user-facing string counts the remaining questions', () => {
  const texts = [guidanceText('zh', { name: AGENT_NAME }), guidanceText('en', { name: AGENT_NAME })]
  for (const step of ONBOARDING_STEPS) {
    texts.push(stepQuestion('zh', step, { name: AGENT_NAME, channel: 'wechat' }), stepQuestion('en', step, { name: AGENT_NAME, channel: 'wechat' }))
  }
  const ui = readFileSync(join(here, 'ui', 'client.js'), 'utf8')
  texts.push(ui.slice(ui.indexOf('const COPY = {'), ui.indexOf('const copy = (')))
  for (const text of texts) {
    assert.ok(!/(\d\/3)|一共三件|three quick questions/i.test(text), `question counting reaches the user: ${text.slice(0, 80)}`)
  }
})

rmSync(dir, { recursive: true, force: true })
console.log(`\nonboarding.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
