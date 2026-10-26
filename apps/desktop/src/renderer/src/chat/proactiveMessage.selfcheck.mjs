#!/usr/bin/env node
/**
 * chat/proactiveMessage.selfcheck.mjs — #165 主动消息在渲染端的**纯映射**门。
 *
 * run（仓库根）：node apps/desktop/src/renderer/src/chat/proactiveMessage.selfcheck.mjs
 *
 * 打的是真函数（`./proactiveMessage.ts`，不 import React/electron，所以 plain node 可跑）：
 *   A. `normalizeProactivePayload`：合法 payload 原样通过；坏 payload（缺 id / 缺 body /
 *      缺 title / 非对象 / 数组）⇒ null（fail-closed，绝不塞垃圾进 chat）。
 *   B. reason 白名单：五类之外的东西一律降级成 'changed'（不认识的值不能让气泡炸）。
 *   C. evidence：非法 kind / 空 id / 重复 ⇒ 丢掉；最多 5 条。
 *   D. `toProactiveChatMessage`：role assistant + `proactive:true` + 标题/理由/证据都在
 *      （`proactive:true` 只给未读红点等内部状态用；界面上不带任何标签，见 H）。
 *   E. `evidenceTarget`：session → open-session；artifact → open-artifact；
 *      run / kb / plugin / 未知 kind → 不可点（**不渲染假按钮**）；空 id ⇒ 不可点，不抛。
 *   F. `proactiveMeta`：非主动消息 / 字段缺失都给出安全默认值（不抛）。
 *   G. 重启不丢卡片：主动消息是靠 main 侧 `appendUiEvent` 落 uievent 的，重启后由
 *      `packages/shared/src/sessionProjection.ts` 折叠成消息。这里**真跑那个纯函数**
 *      断言 `proactive/proactiveTitle/proactiveReason/evidence` 四个字段原样活下来 ——
 *      否则重启之后消息还在、卡片头却没了（静默退化，最难发现的那种 bug）。
 *   H. **#177 反转**：主动消息功能被用户删掉（只保留 run 完成通知），所以原先
 *      「接线必须在」的每条断言现在都是**反向**的 ——
 *        · SessionContext 不许再订阅 `onProactive` / `onProactiveOpen`，不许再
 *          dispatch `toProactiveChatMessage`（但 `onRunNoticeOpen` 必须活着：那是
 *          用户要保留的通知）；
 *        · preload / env.d.ts 不许再有这两个订阅（`onRunNoticeOpen` 保留）；
 *        · MessageBubble 不许再渲染 `ProactiveCardHeader`、不许再 import
 *          proactiveMessage —— 历史里 `proactive:true` 的消息按普通 assistant
 *          回复（只有正文）渲染；
 *        · SettingsPanel 里不许出现 proactive 键 / settingsSet({proactiveEnabled})
 *          （#165 就已经不要开关，#177 连功能都没了）。
 *      A–G 的纯映射函数仍然测：`proactiveMessage.ts` 保留（历史 ui-event 的投影
 *      路径还认那四个字段），只是渲染端不再有调用点。
 *      工具侧的门是 `main/agent/proactive/tool.selfcheck.mjs`（孤儿模块，不调度）。
 *   I. 负向对照（MUT）：`FATIAO_PROACTIVE_MUT=leak-bad` 让 normalize 放行坏 payload ⇒ A 红。
 *
 * 无临时夹具（纯函数 + 源码读），所以没有 mkdtemp。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerHooks } from 'node:module'

const MUT = process.env.FATIAO_PROACTIVE_MUT || ''
const here = dirname(fileURLToPath(import.meta.url))
const rendererRoot = join(here, '..')

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mts|mjs|cjs|js|json)$/.test(specifier) &&
      !context.parentURL?.includes('/node_modules/')
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

let failures = 0
const check = (name, cond, detail) => {
  if (cond) {
    console.log(`PASS ${name}`)
  } else {
    failures += 1
    console.error(`FAIL ${name}${detail === undefined ? '' : ` — ${String(detail).slice(0, 300)}`}`)
  }
}

const mod = await import('./proactiveMessage.ts')
const { normalizeProactivePayload, toProactiveChatMessage, proactiveMeta, evidenceTarget, isProactiveMessage } =
  mod

/** MUT：leak-bad 让坏 payload 也返回一个「能渲染」的对象。 */
function normalize(raw) {
  if (MUT === 'leak-bad') {
    const out = normalizeProactivePayload(raw)
    if (out === null) {
      return { id: 'x', sessionId: 'main', title: 'x', body: 'x', reason: 'changed', evidence: [], at: Date.now() }
    }
    return out
  }
  return normalizeProactivePayload(raw)
}

const GOOD = {
  id: '11111111-2222-3333-4444-555555555555',
  sessionId: 'main',
  title: 'Launch deck is ready',
  body: 'Your 12-slide deck finished exporting.',
  reason: 'changed',
  evidence: [
    { kind: 'artifact', id: 'art-1', label: 'Launch deck' },
    { kind: 'session', id: 'sess-1', label: 'Launch email' },
  ],
  at: 1_760_000_000_000,
}

// ── A. normalize ────────────────────────────────────────────────────────────
const good = normalize(GOOD)
check('a well-formed payload passes normalization', good !== null, JSON.stringify(good))
check('normalize keeps the id', good?.id === GOOD.id, good?.id)
check('normalize keeps the body', good?.body === GOOD.body, good?.body)
check('normalize keeps the title', good?.title === GOOD.title, good?.title)
check('normalize keeps `at`', good?.at === GOOD.at, good?.at)
check('normalize keeps both evidence rows', good?.evidence.length === 2, good?.evidence?.length)

for (const bad of [null, undefined, 42, 'str', [], {}, { id: '', body: 'b', title: 't' }, { id: 'x', body: '', title: 't' }, { id: 'x', body: 'b', title: '  ' }]) {
  check(`malformed payload ${JSON.stringify(bad)} → null (dropped, never rendered)`, normalize(bad) === null, JSON.stringify(normalize(bad)))
}

// sessionId 缺省 ⇒ 主 chat（唯一合法落点）
check('a missing sessionId defaults to the main chat', normalize({ id: 'x', body: 'b', title: 't' })?.sessionId === 'main')

// ── B. reason 白名单 ────────────────────────────────────────────────────────
for (const reason of ['time_sensitive', 'changed', 'requested', 'ready_for_decision', 'new_opportunity']) {
  check(`reason '${reason}' is accepted verbatim`, normalize({ ...GOOD, reason })?.reason === reason)
}
check('an unknown reason degrades to changed (never crashes the bubble)', normalize({ ...GOOD, reason: 'because-i-said-so' })?.reason === 'changed')
check('a missing reason degrades to changed', normalize({ ...GOOD, reason: undefined })?.reason === 'changed')

// ── C. evidence 清洗 ────────────────────────────────────────────────────────
const dirty = normalize({
  ...GOOD,
  evidence: [
    { kind: 'session', id: 's1', label: 'ok' },
    { kind: 'nope', id: 's2', label: 'bad kind' },
    { kind: 'artifact', id: '', label: 'bad id' },
    { kind: 'session', id: 's1', label: 'duplicate' },
    null,
    'string',
    { kind: 'run', id: 'j1' },
    ...Array.from({ length: 10 }, (_, i) => ({ kind: 'artifact', id: `a-${i}`, label: `a${i}` })),
  ],
})
check('bad kinds are dropped', !dirty?.evidence.some((e) => e.kind === 'nope'), JSON.stringify(dirty?.evidence))
check('empty ids are dropped', !dirty?.evidence.some((e) => e.id === ''))
check('duplicates are dropped', dirty?.evidence.filter((e) => e.kind === 'session' && e.id === 's1').length === 1)
check('evidence is capped at 5', (dirty?.evidence.length ?? 0) <= 5, dirty?.evidence.length)
check('a missing label falls back to the id', dirty?.evidence.find((e) => e.kind === 'run')?.label === 'j1', JSON.stringify(dirty?.evidence))
check('a non-array evidence field yields an empty list', normalize({ ...GOOD, evidence: 'nope' })?.evidence.length === 0)

// ── D. toProactiveChatMessage ───────────────────────────────────────────────
const message = toProactiveChatMessage(good)
check('the chat row is an assistant message', message.role === 'assistant', message.role)
check('the chat row carries the body as content', message.content === GOOD.body, message.content)
check('the chat row is flagged proactive (drives unread / internal state, not UI copy)', isProactiveMessage(message) === true, JSON.stringify(message))
check('the chat row keeps the payload id', message.id === GOOD.id, message.id)
check('the chat row keeps the payload timestamp', message.createdAt === GOOD.at, message.createdAt)
check('the chat row carries the title for the card', proactiveMeta(message).title === GOOD.title, proactiveMeta(message).title)
check('the chat row carries the reason', proactiveMeta(message).reason === 'changed', proactiveMeta(message).reason)
check('the chat row carries clickable evidence', proactiveMeta(message).evidence.length === 2, proactiveMeta(message).evidence.length)

check('an ordinary message is not proactive', isProactiveMessage({ id: 'm', role: 'assistant', content: 'hi', createdAt: 1 }) === false)
check('isProactiveMessage(null) is false, not a throw', isProactiveMessage(null) === false)
check('proactiveMeta on an ordinary message is safe', proactiveMeta({ id: 'm', role: 'assistant', content: 'hi' }).evidence.length === 0)

// ── E. evidenceTarget ──────────────────────────────────────────────────────
const tSession = evidenceTarget({ kind: 'session', id: 'sess-9', label: 'S' })
check('session evidence opens that session', tSession.clickable === true && tSession.action === 'open-session' && tSession.sessionId === 'sess-9', JSON.stringify(tSession))
const tArtifact = evidenceTarget({ kind: 'artifact', id: 'art-9', label: 'A' })
check('artifact evidence opens that artifact', tArtifact.clickable === true && tArtifact.action === 'open-artifact' && tArtifact.artifactId === 'art-9', JSON.stringify(tArtifact))
for (const kind of ['run', 'kb', 'plugin', 'mystery']) {
  check(`${kind} evidence is NOT clickable (no fake buttons)`, evidenceTarget({ kind, id: 'x', label: 'x' }).clickable === false)
}
check('evidence without an id is not clickable', evidenceTarget({ kind: 'session', id: '' }).clickable === false)
check('evidenceTarget(null) does not throw', evidenceTarget(null).clickable === false)
check('evidenceTarget("x") does not throw', evidenceTarget('x').clickable === false)

// ── G. 重启不丢卡片：真跑共享投影，断言四个字段活下来 ─────────────────────
{
  const { projectSessionView } = await import('../../../../../../packages/shared/src/sessionProjection.ts')
  const live = toProactiveChatMessage(good)
  // main 侧真正落盘的 patch 形状（deliver.ts#buildUiEventPatch）
  const patch = {
    role: 'assistant',
    content: live.content,
    proactive: true,
    proactiveTitle: live.proactiveTitle,
    proactiveReason: live.proactiveReason,
    evidence: live.evidence,
    createdAt: live.createdAt,
  }
  const projected = projectSessionView({
    transcript: [],
    uiEvents: [{ v: 1, seq: 1, ts: live.createdAt, k: 'msg', id: live.id, d: patch }],
  })
  check('a restart re-materialises the proactive row from its ui-event', projected.messages.length === 1, JSON.stringify(projected.diagnostics))
  const row = projected.messages[0]
  check('the reloaded row is still proactive (the flag survives a restart)', row?.proactive === true, JSON.stringify(row))
  check('the reloaded row keeps its title', row?.proactiveTitle === GOOD.title, row?.proactiveTitle)
  check('the reloaded row keeps its reason', row?.proactiveReason === 'changed', row?.proactiveReason)
  check('the reloaded row keeps its evidence', (row?.evidence ?? []).length === 2, JSON.stringify(row?.evidence))
  check('the reloaded row goes through the same card path', isProactiveMessage(row) === true)
  check('the reloaded row renders the same title in the card', proactiveMeta(row).title === GOOD.title)
}

// ── H. #177：源码级接线**反向**钉死（proactive 已删除）───────────────────
//
// #165 时代这一组是「订阅必须在，卡片必须渲染」。用户 #177 item 3 把主动消息整体
// 删了（只保留 run 完成通知），所以这里全部**反向**断言：谁把接线加回来，谁就红。
// 纯映射函数（A–G）仍然测 —— 它们是 `proactiveMessage.ts` 的遗留 API，历史消息的
// 投影路径还在用；但**渲染端不再有任何调用点**。
const ctxSrc = readFileSync(join(rendererRoot, 'state', 'SessionContext.tsx'), 'utf8')
const stripComments = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
const ctxCode = stripComments(ctxSrc)

check(
  'SessionContext does NOT subscribe to onProactive (#177 deleted the feature)',
  !/window\.api\.onProactive\(/.test(ctxCode),
  'SessionContext still subscribes window.api.onProactive(',
)
check(
  'SessionContext does NOT subscribe to onProactiveOpen either',
  !/window\.api\.onProactiveOpen\(/.test(ctxCode),
  'SessionContext still subscribes window.api.onProactiveOpen(',
)
check(
  'SessionContext no longer dispatches a proactive row into the main chat',
  !/toProactiveChatMessage/.test(ctxCode) && !/normalizeProactivePayload/.test(ctxCode),
  'SessionContext still imports/dispatches the proactive payload mapping',
)
// 反过来的正向半边：通知（用户要保留的那部分）仍在。
check(
  'SessionContext KEEPS the run-notice click subscription (the 通知 the user kept)',
  /window\.api\.onRunNoticeOpen\(/.test(ctxCode) && /type: 'session\/select', sessionId: sid/.test(ctxCode),
  'onRunNoticeOpen wiring disappeared',
)
// 未读点是死字段：侧栏（不在本 lane 文件集里）仍读它，所以字段本身保留，
// 但**没有任何东西会把它置 true**。
check(
  'nothing sets proactiveUnread to true any more (only the Reset false path survives)',
  !/setProactiveUnread\(true\)/.test(ctxCode),
  'setProactiveUnread(true) came back',
)

// preload / env.d.ts：两个 proactive 订阅必须消失，run 通知必须还在。
const preloadSrc = readFileSync(join(rendererRoot, '..', '..', 'preload', 'index.ts'), 'utf8')
const preloadCode = stripComments(preloadSrc)
check('preload no longer exposes onProactive', !/onProactive\s*:/.test(preloadCode), 'preload still exposes onProactive')
check('preload no longer exposes onProactiveOpen', !/onProactiveOpen\s*:/.test(preloadCode), 'preload still exposes onProactiveOpen')
check(
  'preload no longer listens on agent:proactive / agent:proactive:open',
  !/ipcRenderer\.on\('agent:proactive/.test(preloadCode),
  'preload still listens on a proactive channel',
)
check(
  'preload KEEPS onRunNoticeOpen on agent:runNotice:open',
  /onRunNoticeOpen\s*:/.test(preloadCode) && /ipcRenderer\.on\('agent:runNotice:open'/.test(preloadCode),
  'the run-notice preload bridge disappeared',
)

const envDtsSrc = readFileSync(join(rendererRoot, 'env.d.ts'), 'utf8')
check('env.d.ts drops onProactive', !/^\s*onProactive\s*:/m.test(envDtsSrc), 'env.d.ts still declares onProactive')
check('env.d.ts drops onProactiveOpen', !/^\s*onProactiveOpen\s*:/m.test(envDtsSrc), 'env.d.ts still declares onProactiveOpen')
check('env.d.ts keeps onRunNoticeOpen', /^\s*onRunNoticeOpen\s*:/m.test(envDtsSrc), 'env.d.ts lost onRunNoticeOpen')

// LeftSidebar 不在本 lane 的文件集里（不许改），所以这几条**原样保留**：它仍然
// 读 `proactiveUnread` 画小圆点。字段现在恒为 false（没人再置 true，见上），所以
// 圆点永远不亮 —— 是死代码，不是行为回退。留着这几条是为了让「谁把它接回去」有门。
const sidebarSrc = readFileSync(join(rendererRoot, 'layout', 'LeftSidebar.tsx'), 'utf8')
check('LeftSidebar still renders the (now permanent-off) main-chat unread dot', /proactive-unread-dot/.test(sidebarSrc))
check('LeftSidebar only paints the dot when the flag is true', /proactiveUnread && \(/.test(sidebarSrc))
check('LeftSidebar clears the dot on entering the main chat', /markProactiveRead\(\)/.test(sidebarSrc))
check('the unread dot reuses existing css vars (no new stylesheet)', /var\(--ft-accent\)/.test(sidebarSrc) && !/ft-proactive-dot/.test(sidebarSrc))

const panelSrc = readFileSync(join(rendererRoot, 'layout', 'SettingsPanel.tsx'), 'utf8')
// #165 用户定稿 + #177：主动消息**从来没有 UI 开关**，现在连功能都没了。
// 反向断言：设置页不许把开关加回来 —— 加回来就是产品回退。
check('SettingsPanel has no proactive switch (the feature is gone, not configurable)', !/settings\.proactive/.test(panelSrc))
check('SettingsPanel does not write proactiveEnabled through settingsSet', !/settingsSet\(\{\s*proactiveEnabled/.test(panelSrc))
check(
  'SettingsPanel carries no proactive toggle testid / hook',
  !/proactive-settings-toggle/.test(panelSrc) && !/useProactiveSetting/.test(panelSrc),
)

const bubbleSrc = readFileSync(join(rendererRoot, 'chat', 'MessageBubble.tsx'), 'utf8')
const bubbleCode = stripComments(bubbleSrc)
// #177：卡片头整体删除。旧消息（历史里 proactive:true）按**普通 assistant 回复**
// 渲染 —— 只有正文，没有标题、没有证据按钮、没有标签。
check('MessageBubble does NOT render ProactiveCardHeader', !/ProactiveCardHeader/.test(bubbleCode), 'ProactiveCardHeader call/definition came back')
check('MessageBubble does not even import the proactive mapping helpers', !/from '\.\/proactiveMessage'/.test(bubbleCode), 'MessageBubble still imports proactiveMessage')
check('MessageBubble renders NO proactive card label (no "heads-up" marker)', !/proactive\.cardLabel/.test(bubbleSrc))
check('MessageBubble renders no proactive label testid either', !/proactive-card-label/.test(bubbleSrc))
check('MessageBubble no longer builds the clickable evidence row', !/ft-proactive-evidence/.test(bubbleSrc))
check('MessageBubble makes no proactive-only branch', !/isProactiveMessage\(message\)/.test(bubbleCode))
check(
  'MessageBubble no longer resolves artifact evidence to an owning session',
  !/artifactGet\(\{ id: target\.artifactId \}\)/.test(bubbleCode),
)

// i18n keys must exist in the landed catalogue (parent-owned; we only consume them).
// `settings.proactive` / `settings.proactiveDesc` / `proactive.cardLabel` all stay in
// the catalogue: #177 leaves the copy for parity (dead keys, not a 9-locale sweep).
const i18nSrc = readFileSync(join(rendererRoot, 'i18n', 'i18n.ts'), 'utf8')
for (const key of ['proactive.cardLabel']) {
  check(`i18n catalogue carries '${key}' (parent-owned dead key left for parity)`, i18nSrc.includes(`'${key}'`))
}
// §0 规则 8：用户可见文案必须走 t(locale, key)。注释里的中文是仓库惯例，不算文案；
// 这里钉的是「被引号包住的中文字面量」（= 真正会被渲染出去的那种）。
check(
  'no hardcoded proactive copy strings in the renderer files we touched',
  !/['"`][^'"`]*[\u4e00-\u9fff][^'"`]*['"`]/.test(bubbleCode) &&
    !/['"`][^'"`]*[\u4e00-\u9fff][^'"`]*['"`]/.test(panelSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')),
)

// ── 结果 ───────────────────────────────────────────────────────────────────
if (failures > 0) {
  console.error(`\n${failures} FAILED`)
  process.exit(1)
}
console.log('\nall good')
