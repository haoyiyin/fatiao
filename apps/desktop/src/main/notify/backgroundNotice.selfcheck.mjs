#!/usr/bin/env node
/**
 * notify/backgroundNotice.selfcheck.mjs — QA-1026 §6 的门：后台 run 跑完的通知。
 *
 * run（仓库根）：node --import tsx apps/desktop/src/main/notify/backgroundNotice.selfcheck.mjs
 *
 * 为什么这能当门：`backgroundNotice.ts` 把「该不该发」和「怎么发」拆成两层，依赖
 * 全部注入，所以这里能用一个 **spy Notification ctor** 把整个副作用面钉死 ——
 * **一个 electron 都不用加载**（模块自身只动态 `import('electron')`，而这里的
 * `loadNotification` 把它整个替换成 spy）。
 *
 * 钉住的每一条：
 *   1. 一次后台 run ⇒ **恰好 1 条**通知（title/body 来自 copy 表，不是拼字符串）；
 *   2. 窗口在前台 ⇒ **0 条**，并且**连 loader 都不调**（闸门先于 electron）；
 *   3. 同一 session+turn 5 s 内 ⇒ **1 条**（去重），超过 5 s ⇒ 第 2 条；不同 session
 *      或不同 turn 不被误去重；
 *   4. `click` ⇒ 主窗 `show()` + `focus()` + `webContents.send('agent:runNotice:open',
 *      { sessionId })` —— 路由的是**这次 run 的** sessionId，不是旧的；
 *   5. `Notification.isSupported() === false` ⇒ 不抛、不发（Linux 无 dbus 常态）；
 *   6. 失败/异常路径全部静默降级：坏入参、loader 抛错、ctor 抛错、send 抛错 ——
 *      一个 throw 都不许漏出来，只留一条 warn；
 *   7. zh/en 文案由 UI locale 决定（'zh-CN' ⇒ zh，'en-US' ⇒ en），失败 run 用失败文案。
 *   8.（#183 ③b）`silent: true` ⇒ **0 条**、`reason:'silent'`、**连 loader 都不调**，
 *      并且**不写 5 s 去重表**（同一 session+turn 紧接着的正常调用仍然要能响）。
 *
 * #177（用户 item 3：删掉主动消息 proactive，但保留通知）：本模块就是**保留下来的
 * 那一半**。⑧ 那组的频道断言因此**反转**了 —— 以前要求 preload 里存在
 * `agent:proactive` / `agent:proactive:open`（拿它们当「已有频道」的参照物），现在
 * 要求它们**消失**，而 `agent:runNotice:open` 仍在 preload 里、仍只有一个发布者。
 * 同一组里还加了三条源码扫描，钉住 proactive 的宿主接线确实被拔掉：
 * `HOST_SERVICE_ALLOWLIST` 不含 `proactiveTick`、没有 `provideHostService`、boot
 * 不调 `registerProactiveTools()`。①–⑦、⑨ 一律**未改**（spy Notification / 前台
 * 跳过 / 去重 / 不支持 / isBackgroundRun 都还是原样）。
 *
 * Mutation proof（报告里有 revert 行 + RED 行 + sha256）：
 *   · 删掉 `if (isFocused()) return …`  ⇒ 前台断言红；
 *   · 删掉去重分支                ⇒ 5 s 去重断言红；
 *   · 把 click 里 openSession 写死  ⇒ 路由断言红；
 *   · 删掉 `isSupported() === false` 分支 ⇒ 不支持断言红。
 */
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const mod = await import('./backgroundNotice.ts')
const {
  createBackgroundNotifier,
  buildRunDoneNotice,
  noticeLocaleOf,
  RUN_NOTICE_CHANNEL,
  RUN_NOTICE_DEDUPE_MS,
  AUTOMATION_CALLER_SLUG,
} = mod

let failures = 0
const check = (name, cond, detail) => {
  if (cond) {
    console.log(`PASS ${name}`)
  } else {
    failures += 1
    console.error(`FAIL ${name}${detail === undefined ? '' : ` — ${String(detail).slice(0, 400)}`}`)
  }
}

// ── 装配：spy Notification ctor + spy 窗口 + 可控时钟 ────────────────────────
function makeSpyCtor({ supported = true, throwOnShow = false } = {}) {
  const created = []
  const ctor = function SpyNotification(opts) {
    const handlers = new Map()
    const inst = {
      opts,
      shown: 0,
      on(event, cb) {
        handlers.set(event, cb)
        return inst
      },
      show() {
        if (throwOnShow) throw new Error('show refused')
        inst.shown += 1
      },
      click() {
        const cb = handlers.get('click')
        if (typeof cb === 'function') cb()
      },
      handlerNames: () => [...handlers.keys()],
    }
    created.push(inst)
    return inst
  }
  ctor.isSupported = () => supported
  return { ctor, created }
}

function makeWindow({ focused = false, throwOnSend = false } = {}) {
  const calls = { show: 0, focus: 0, sends: [] }
  const win = {
    isDestroyed: () => false,
    isFocused: () => focused,
    show: () => {
      calls.show += 1
    },
    focus: () => {
      calls.focus += 1
    },
    webContents: {
      send: (channel, payload) => {
        if (throwOnSend) throw new Error('renderer gone')
        calls.sends.push({ channel, payload })
      },
    },
  }
  return { win, calls, setFocused: (v) => (win.isFocused = () => v) }
}

/**
 * 一个 notifier 的完整替身环境：时钟、窗口、ctor、loader 计数、warn 收集。
 * `focused` 可以中途切换（模拟用户切回前台）。
 * `platform` 显式默认 'linux'：这台自检必须在任何宿主 OS 上给同样的结果（§6 的
 * darwin 诊断只看注入值，不看 `process.platform`）。
 */
function harness(opts = {}) {
  const spy = makeSpyCtor({ supported: opts.supported !== false, throwOnShow: opts.throwOnShow === true })
  const w = makeWindow({ focused: opts.focused === true, throwOnSend: opts.throwOnSend === true })
  let t = 1_000_000
  const warns = []
  let loaderCalls = 0
  const notifier = createBackgroundNotifier({
    isWindowFocused: () => w.win.isFocused(),
    getWindow: () => w.win,
    locale: opts.locale ?? 'zh',
    platform: opts.platform ?? 'linux',
    loadNotification: async () => {
      loaderCalls += 1
      if (opts.loaderThrows) throw new Error('electron missing')
      return spy.ctor
    },
    now: () => t,
    warn: (m, d) => warns.push({ m, d }),
  })
  return {
    notifier,
    spy,
    w,
    warns,
    advance: (ms) => {
      t += ms
    },
    now: () => t,
    loaderCalls: () => loaderCalls,
    focus: (v) => w.setFocused(v),
  }
}

// ── 纯函数：文案 / locale ───────────────────────────────────────────────────
check('noticeLocaleOf keeps zh for zh-CN', noticeLocaleOf('zh-CN') === 'zh', noticeLocaleOf('zh-CN'))
check('noticeLocaleOf maps en-US to en', noticeLocaleOf('en-US') === 'en', noticeLocaleOf('en-US'))
check('noticeLocaleOf defaults to zh on empty input', noticeLocaleOf('') === 'zh', noticeLocaleOf(''))
check('the run-notice channel name is agent:runNotice:open', RUN_NOTICE_CHANNEL === 'agent:runNotice:open', RUN_NOTICE_CHANNEL)
check('the automation caller marker is the automation pack slug', AUTOMATION_CALLER_SLUG === 'automation', AUTOMATION_CALLER_SLUG)
check('the dedupe window is 5 s', RUN_NOTICE_DEDUPE_MS === 5_000, RUN_NOTICE_DEDUPE_MS)

const zhDone = buildRunDoneNotice({ title: '周报汇总', ok: true }, 'zh')
check('zh ok notice says the task finished', zhDone.title === '任务完成', zhDone.title)
check('zh ok notice names the run title', zhDone.body.includes('周报汇总'), zhDone.body)
const zhFail = buildRunDoneNotice({ title: '周报汇总', ok: false }, 'zh')
check('zh failed notice says the task failed', zhFail.title === '任务失败', zhFail.title)
const enDone = buildRunDoneNotice({ title: 'Weekly digest', ok: true }, 'en-US')
check('en ok notice is english', enDone.title === 'Task finished' && enDone.body.includes('Weekly digest'), JSON.stringify(enDone))
const blank = buildRunDoneNotice({ title: '   ', ok: true }, 'zh')
check('a blank title falls back to the untitled copy', blank.body.includes('后台任务'), blank.body)
const long = buildRunDoneNotice({ title: 'x'.repeat(300), ok: true }, 'zh')
check('a very long title is cut before it reaches the OS notification', !long.body.includes('x'.repeat(120)), long.body.length)

// ── ① 一次后台 run ⇒ 恰好 1 条 ──────────────────────────────────────────────
{
  const h = harness({ locale: 'zh' })
  h.focus(false)
  const r = await h.notifier.notifyRunDone({ sessionId: 'sess-1', title: '周报汇总', ok: true, turnId: 'run-1' })
  check('an unfocused background run raises exactly one notification', h.spy.created.length === 1, JSON.stringify(h.spy.created.length))
  check('the notification is shown (not just constructed)', h.spy.created[0]?.shown === 1, h.spy.created[0]?.shown)
  check('the notification carries the zh copy', h.spy.created[0]?.opts?.title === '任务完成' && String(h.spy.created[0]?.opts?.body).includes('周报汇总'), JSON.stringify(h.spy.created[0]?.opts))
  check('a fired notification reports notified:true', r.notified === true, JSON.stringify(r))
  check('a failed run uses the failed copy', (await (async () => {
    const h2 = harness({ locale: 'zh' })
    h2.focus(false)
    await h2.notifier.notifyRunDone({ sessionId: 'sess-f', title: '备份', ok: false, turnId: 'run-f' })
    return h2.spy.created[0]?.opts?.title === '任务失败'
  })()) === true, 'failed copy mismatch')
}

// ── ② 前台 ⇒ 0 条，且不碰 electron ─────────────────────────────────────────
{
  const h = harness({ focused: true })
  const r = await h.notifier.notifyRunDone({ sessionId: 'sess-2', title: '前台任务', ok: true, turnId: 'run-2' })
  check('a focused window is never interrupted by a notification', h.spy.created.length === 0, h.spy.created.length)
  check('a focused window skips before electron is even loaded', h.loaderCalls() === 0, h.loaderCalls())
  check('a focused skip reports reason=focused', r.notified === false && r.reason === 'focused', JSON.stringify(r))
  // 用户切回前台以后再来一次：仍然不发（闸门读的是当前焦点，不是缓存）。
  h.focus(false)
  await h.notifier.notifyRunDone({ sessionId: 'sess-2b', title: '后台任务', ok: true, turnId: 'run-2b' })
  check('unfocusing the window re-arms the notifier', h.spy.created.length === 1, h.spy.created.length)
}

// ── ③ 5 s 去重 ─────────────────────────────────────────────────────────────
{
  const h = harness()
  h.focus(false)
  await h.notifier.notifyRunDone({ sessionId: 'sess-3', title: '去重', ok: true, turnId: 'run-3' })
  const dup = await h.notifier.notifyRunDone({ sessionId: 'sess-3', title: '去重', ok: true, turnId: 'run-3' })
  check('the same session+turn within 5 s does not notify twice', h.spy.created.length === 1, h.spy.created.length)
  check('the deduped call reports reason=deduped', dup.notified === false && dup.reason === 'deduped', JSON.stringify(dup))
  h.advance(4_999)
  await h.notifier.notifyRunDone({ sessionId: 'sess-3', title: '去重', ok: true, turnId: 'run-3' })
  check('the dedupe window covers the full 5 s', h.spy.created.length === 1, h.spy.created.length)
  h.advance(2)
  await h.notifier.notifyRunDone({ sessionId: 'sess-3', title: '去重', ok: true, turnId: 'run-3' })
  check('after 5 s the same run may notify again', h.spy.created.length === 2, h.spy.created.length)
  await h.notifier.notifyRunDone({ sessionId: 'sess-3', title: '去重', ok: true, turnId: 'run-3b' })
  check('a different turn of the same session is not deduped', h.spy.created.length === 3, h.spy.created.length)
  await h.notifier.notifyRunDone({ sessionId: 'sess-3c', title: '去重', ok: true, turnId: 'run-3' })
  check('a different session with the same turn id is not deduped', h.spy.created.length === 4, h.spy.created.length)
}

// ── ③b #183：静默闸门（proactive 的 SILENT 约定）─────────────────────────────
{
  const h = harness()
  h.focus(false)
  const r = await h.notifier.notifyRunDone({
    sessionId: 'sess-silent',
    title: '不需要打扰',
    ok: true,
    turnId: 'run-silent',
    silent: true,
  })
  check('a silent run creates no Notification', h.spy.created.length === 0, h.spy.created.length)
  check('a silent run reports reason=silent', r.notified === false && r.reason === 'silent', JSON.stringify(r))
  check('a silent skip never loads electron', h.loaderCalls() === 0, h.loaderCalls())
  check('a silent skip is not a diagnostic warn', h.warns.length === 0, JSON.stringify(h.warns))

  // 静默不是「已经通知过」：去重表必须一点都没被动过。
  const after = await h.notifier.notifyRunDone({
    sessionId: 'sess-silent',
    title: '真的发了',
    ok: true,
    turnId: 'run-silent',
  })
  check('the silent path leaves the 5 s dedupe window untouched', after.notified === true, JSON.stringify(after))
  check('the same session+turn still notifies right after a silent call', h.spy.created.length === 1, h.spy.created.length)
  const nowDup = await h.notifier.notifyRunDone({
    sessionId: 'sess-silent',
    title: '真的发了',
    ok: true,
    turnId: 'run-silent',
  })
  check('dedupe still applies to the real (non-silent) notice', nowDup.reason === 'deduped', JSON.stringify(nowDup))

  // 老调用方（不带 silent / silent:false）字节不变。
  const plain = harness()
  plain.focus(false)
  const p1 = await plain.notifier.notifyRunDone({ sessionId: 'sess-plain', title: 'p', ok: true, turnId: 'run-p' })
  check('silent:false (and absent) notifies exactly like before', p1.notified === true && plain.spy.created.length === 1, JSON.stringify(p1))
}

// ── ④ click 路由 sessionId + show/focus ────────────────────────────────────
{
  const h = harness()
  h.focus(false)
  await h.notifier.notifyRunDone({ sessionId: 'sess-click-A', title: 'A', ok: true, turnId: 'run-A' })
  await h.notifier.notifyRunDone({ sessionId: 'sess-click-B', title: 'B', ok: true, turnId: 'run-B' })
  check('the click handler is registered on every notification', h.spy.created.every((n) => n.handlerNames().includes('click')), JSON.stringify(h.spy.created.map((n) => n.handlerNames())))
  h.spy.created[1].click()
  const sends = h.w.calls.sends
  check('clicking a notification sends agent:runNotice:open', sends.length === 1 && sends[0].channel === RUN_NOTICE_CHANNEL, JSON.stringify(sends))
  check('the click routes THIS run sessionId, not a stale one', sends[0]?.payload?.sessionId === 'sess-click-B', JSON.stringify(sends[0]?.payload))
  check('the click restores the window (show + focus)', h.w.calls.show === 1 && h.w.calls.focus === 1, JSON.stringify(h.w.calls))
}

// ── ⑤ isSupported() === false ⇒ 不抛 / 不发 ───────────────────────────────
{
  const h = harness({ supported: false })
  h.focus(false)
  let threw = null
  let r = null
  try {
    r = await h.notifier.notifyRunDone({ sessionId: 'sess-5', title: '无通知服务', ok: true, turnId: 'run-5' })
  } catch (err) {
    threw = err
  }
  check('an unsupported notification service does not throw', threw === null, threw)
  check('an unsupported notification service creates no Notification', h.spy.created.length === 0, h.spy.created.length)
  check('an unsupported skip reports reason=unsupported', r?.notified === false && r?.reason === 'unsupported', JSON.stringify(r))
}

// ── ⑥ 静默降级：坏入参 / loader 抛 / ctor 抛 / send 抛 ────────────────────
{
  const h = harness()
  h.focus(false)
  let threw = null
  let r = null
  try {
    r = await h.notifier.notifyRunDone({ sessionId: '', title: 'x', ok: true })
  } catch (err) {
    threw = err
  }
  check('an empty sessionId does not throw', threw === null, threw)
  check('an empty sessionId sends nothing', h.spy.created.length === 0 && r?.reason === 'invalid', JSON.stringify(r))

  const hl = harness({ loaderThrows: true })
  hl.focus(false)
  let threw2 = null
  let r2 = null
  try {
    r2 = await hl.notifier.notifyRunDone({ sessionId: 'sess-6', title: 'loader', ok: true, turnId: 'run-6' })
  } catch (err) {
    threw2 = err
  }
  check('a failing electron loader does not throw', threw2 === null, threw2)
  check('a failing electron loader yields reason=unavailable', r2?.reason === 'unavailable', JSON.stringify(r2))
  check('a failing electron loader leaves one diagnostic warn', hl.warns.length === 1, JSON.stringify(hl.warns))

  const hs = harness({ throwOnShow: true })
  hs.focus(false)
  let threw3 = null
  let r3 = null
  try {
    r3 = await hs.notifier.notifyRunDone({ sessionId: 'sess-6b', title: 'show', ok: true, turnId: 'run-6b' })
  } catch (err) {
    threw3 = err
  }
  check('a throwing Notification.show() does not escape', threw3 === null, threw3)
  check('a throwing show() degrades to reason=error', r3?.reason === 'error', JSON.stringify(r3))

  const hsend = harness({ throwOnSend: true })
  hsend.focus(false)
  await hsend.notifier.notifyRunDone({ sessionId: 'sess-6c', title: 'send', ok: true, turnId: 'run-6c' })
  let threw4 = null
  try {
    hsend.spy.created[0].click()
  } catch (err) {
    threw4 = err
  }
  check('a click whose IPC send fails does not throw', threw4 === null, threw4)
  check('a failed click send is still reported as a warn', hsend.warns.length === 1, JSON.stringify(hsend.warns))
}

// ── ⑦ 无窗口也不能崩（托盘退出/窗口已销毁）─────────────────────────────────
{
  const spy = makeSpyCtor()
  const warns = []
  let loaderCalls = 0
  const notifier = createBackgroundNotifier({
    isWindowFocused: () => false,
    getWindow: () => null,
    locale: () => 'en',
    platform: 'linux',
    loadNotification: async () => {
      loaderCalls += 1
      return spy.ctor
    },
    warn: (m) => warns.push(m),
  })
  const r = await notifier.notifyRunDone({ sessionId: 'sess-7', title: 'No window', ok: true, turnId: 'run-7' })
  check('a notifier with no window still notifies', r.notified === true && spy.created.length === 1, JSON.stringify(r))
  check('no-window notices use the en copy from a locale getter', spy.created[0]?.opts?.title === 'Task finished', JSON.stringify(spy.created[0]?.opts))
  let threw = null
  try {
    spy.created[0].click()
  } catch (err) {
    threw = err
  }
  check('clicking with no window does not throw', threw === null, threw)
  check('clicking with no window still produces no warn', warns.length === 0, JSON.stringify(warns))
  check('the loader is loaded at most once per notifier', loaderCalls === 1, loaderCalls)
  check('notifier.locale() resolves the injected locale', notifier.locale() === 'en', notifier.locale())
}

// ── ⑧ 接线：agentIpc 的 run-completion hook + pluginRuntime 的 caller 标记 ──
//
// 这一组是**源码级**断言（不加载 electron）：上面 ①–⑦ 证明了 notifier 本身的
// 行为，这里证明「它真的被接在 run 终态上」并且「automation 的 callerSlug 真的
// 走到了 isBackgroundRun」。没有这一组，模块可以全绿而产品完全不发通知。
{
  const { readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const srcRoot = join(here, '..')
  const agentIpcSrc = readFileSync(join(srcRoot, 'agentIpc.ts'), 'utf8')
  const pluginRuntimeSrc = readFileSync(join(srcRoot, 'pluginRuntime.ts'), 'utf8')
  const selfSrc = readFileSync(join(here, 'backgroundNotice.ts'), 'utf8')

  check(
    'agentIpc judges background runs through isBackgroundRun',
    /isBackgroundRun\(\{\s*callerSlug,\s*windowFocused\s*\}\)/.test(agentIpcSrc),
    'agentIpc.ts has no isBackgroundRun({ callerSlug, windowFocused }) call',
  )
  check(
    'the run-completion hook only fires on done/error terminal events',
    /if \(event\.kind === 'done' \|\| event\.kind === 'error'\)/.test(agentIpcSrc),
    'agentIpc.ts terminal-event guard missing',
  )
  check(
    'the hook is inside emit() so every producer (inproc/worker/steps/catch) is covered',
    (() => {
      const emitIdx = agentIpcSrc.indexOf('const emit = (event: AgentEvent)')
      const hookIdx = agentIpcSrc.indexOf('isBackgroundRun({ callerSlug, windowFocused })')
      const emitEnd = agentIpcSrc.indexOf('// Slice 1: the DIRECT initial user_message')
      return emitIdx !== -1 && hookIdx > emitIdx && emitEnd > hookIdx
    })(),
    'the notice hook is not inside emit()',
  )
  check(
    'the hook is awaited-nowhere and swallow-guarded (a notice can never fail a run)',
    /void runNotifier[\s\S]{0,900}\.catch\(\(\) => \{\}\)/.test(agentIpcSrc),
    'the notifyRunDone call is not fire-and-forget with a catch',
  )
  check(
    "#183: agentIpc decides `silent` from the run's last assistant text (SILENT / empty)",
    /silent: ok && callerSlug === PROACTIVE_CALLER_SLUG && isSilentRunReply\(lastAssistantText\(sessionId, handle\.runId\)\)/.test(agentIpcSrc),
    'agentIpc stopped computing the silent flag for the notice',
  )
  check(
    '#183: the silent flag is scoped to proactive — no other background run loses its notice',
    /const PROACTIVE_CALLER_SLUG = 'proactive'/.test(agentIpcSrc) &&
      !/silent: ok && isSilentRunReply/.test(agentIpcSrc),
    'the silent flag applies to every background run, not just proactive',
  )
  check(
    "the notice title comes from the session index so an automation job is named",
    /getSessionEntry\(sessionId\)\?\.title/.test(agentIpcSrc),
    'agentIpc does not read the session title for the notice',
  )
  check(
    'the notifier is built from the same window getter as every other agent IPC',
    /createBackgroundNotifier\(\{[\s\S]{0,600}isWindowFocused: \(\) => \{[\s\S]{0,200}getMainWindow\(\)\?\.isFocused\(\) === true/.test(agentIpcSrc),
    'agentIpc builds the notifier from a different focus source',
  )
  check(
    'pluginRuntime forwards the callerSlug marker into runAgentGoal',
    /runAgentGoal\(\s*callerSlug\s*\? \(\{ \.\.\.\(args as object\), callerSlug \}/.test(pluginRuntimeSrc),
    'the callerSlug passthrough into runAgentGoal disappeared',
  )
  check(
    'the notifier module never statically imports electron',
    !/^import[^\n]*from 'electron'/m.test(selfSrc),
    'backgroundNotice.ts has a static electron import (it would not load in plain node)',
  )
  check(
    'the notifier loads electron dynamically',
    /await import\('electron'\)/.test(selfSrc),
    'no dynamic import(electron) in backgroundNotice.ts',
  )
  // 频道名不能是重复发明。#177（用户删掉主动消息）：preload 里原来的
  // `agent:proactive` / `agent:proactive:open` **已经不存在**，所以旧断言
  // 「这两个频道必须已存在」是**反向**了的 —— 现在要求它们**不在** preload 里，
  // 而 run-notice 频道仍必须存在且唯一。
  const preloadSrc = readFileSync(join(srcRoot, '..', 'preload', 'index.ts'), 'utf8')
  const preloadChannels = [...preloadSrc.matchAll(/ipcRenderer\.on\('([^']+)'/g)].map((m) => m[1])
  check(
    'the deleted proactive channels are gone from preload (#177)',
    !preloadChannels.includes('agent:proactive') && !preloadChannels.includes('agent:proactive:open'),
    JSON.stringify(preloadChannels),
  )
  check(
    'the run-notice channel IS subscribed by preload (the 通知 the user kept)',
    preloadChannels.includes(RUN_NOTICE_CHANNEL),
    JSON.stringify(preloadChannels),
  )
  const mainDirSrcs = []
  {
    const { readdirSync, statSync } = await import('node:fs')
    const walk = (dir) => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, ent.name)
        if (ent.isDirectory()) {
          if (ent.name === 'node_modules' || ent.name === 'out') continue
          walk(p)
        } else if (ent.isFile() && /\.(ts|tsx)$/.test(ent.name) && statSync(p).isFile()) {
          mainDirSrcs.push(p)
        }
      }
    }
    walk(srcRoot)
  }
  const publishers = mainDirSrcs.filter((p) => !p.endsWith('/notify/backgroundNotice.ts') && readFileSync(p, 'utf8').includes(RUN_NOTICE_CHANNEL))
  check(
    'agent:runNotice:open has exactly ONE publisher in main (no duplicate channel invented)',
    publishers.length === 0,
    JSON.stringify(publishers),
  )
  check(
    'the run-notice channel is not a copy of the (deleted) proactive channels',
    RUN_NOTICE_CHANNEL !== 'agent:proactive' && RUN_NOTICE_CHANNEL !== 'agent:proactive:open',
    RUN_NOTICE_CHANNEL,
  )
  // #177: the surviving 通知 must not be hooked through the deleted feature's
  // plumbing. These source scans are the cheapest place to pin "proactiveTick is
  // really gone" from the main-process side (we may not edit pluginRuntime.ts's
  // own selfchecks; this file is in the lane's set).
  const hostBridgeSrc = readFileSync(join(srcRoot, 'plugins', 'hostBridge.ts'), 'utf8')
  const pluginRuntimeSrc2 = readFileSync(join(srcRoot, 'pluginRuntime.ts'), 'utf8')
  const bootSrc = readFileSync(join(srcRoot, 'index.ts'), 'utf8')
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  const allowlistLine = /const HOST_SERVICE_ALLOWLIST = \[([^\]]*)\]/.exec(strip(hostBridgeSrc))
  check(
    'HOST_SERVICE_ALLOWLIST does not list proactiveTick',
    !!allowlistLine && !/'proactiveTick'/.test(allowlistLine[1]),
    allowlistLine ? allowlistLine[1] : 'allowlist not found',
  )
  check(
    'the host does not provideHostService(proactiveTick)',
    !/provideHostService\(\s*'proactiveTick'/.test(strip(pluginRuntimeSrc2)),
    'pluginRuntime still provides proactiveTick',
  )
  check(
    'boot does not registerProactiveTools()',
    !/registerProactiveTools\s*\(/.test(strip(bootSrc)),
    'index.ts still calls registerProactiveTools()',
  )
}

// ── ⑨ isBackgroundRun：后台判定的四个 case ──────────────────────────────────
{
  const { isBackgroundRun } = mod
  check('an automation job is a background run even when the window is focused', isBackgroundRun({ callerSlug: 'automation', windowFocused: true }) === true)
  check('an automation job is a background run when unfocused too', isBackgroundRun({ callerSlug: 'automation', windowFocused: false }) === true)
  check('an unfocused composer run is a background run', isBackgroundRun({ callerSlug: undefined, windowFocused: false }) === true)
  check('a focused composer run is NOT a background run', isBackgroundRun({ callerSlug: undefined, windowFocused: true }) === false)
  check('another pack (channel bot) is only a background run when unfocused', isBackgroundRun({ callerSlug: 'agents', windowFocused: true }) === false && isBackgroundRun({ callerSlug: 'agents', windowFocused: false }) === true)
}

// ── ⑩ macOS 诊断：notified:true 不等于「Notification Center 真的弹了」──────────
//
// #186-6（用户 macbook 实测）：未签名 / ad-hoc `Identifier=Electron` 的包，系统收到
// `show()` 后**异步静默丢弃**，没有任何回执。所以 darwin 上 `notified:true` 是个半真
// 话：把这层不确定性写明（`degraded:true` + 每个进程一条 warn），下一次真机跑才能
// 区分「系统丢了」与「我们压根没调 show()」。闸门（前台 / 去重 / 静默 / 不支持）
// 一条都不变。
{
  const d1 = harness({ platform: 'darwin' })
  d1.focus(false)
  const r = await d1.notifier.notifyRunDone({ sessionId: 'sess-mac', title: '定时任务', ok: true, turnId: 'run-mac' })
  check('darwin: the notice is still created and shown', d1.spy.created.length === 1 && d1.spy.created[0].shown === 1, JSON.stringify(d1.spy.created.length))
  check('darwin: the result still says notified:true', r.notified === true, JSON.stringify(r))
  check('darwin: the result is marked degraded (delivery is not observable)', r.degraded === true, JSON.stringify(r))
  check(
    'darwin: exactly one warn line explains the Notification Center risk',
    d1.warns.length === 1 && /darwin/.test(String(d1.warns[0].m)) && /Notification Center/.test(String(d1.warns[0].m)),
    JSON.stringify(d1.warns),
  )

  // 第二个 notifier（同一个进程）不应该再刷一遍同样的警告。
  const d2 = harness({ platform: 'darwin' })
  d2.focus(false)
  const r2 = await d2.notifier.notifyRunDone({ sessionId: 'sess-mac-2', title: '定时任务', ok: true, turnId: 'run-mac-2' })
  check('darwin: the second notice still notifies', r2.notified === true && r2.degraded === true, JSON.stringify(r2))
  check('darwin: the warn is rate-limited to once per process', d2.warns.length === 0, JSON.stringify(d2.warns))

  // darwin 上的其它闸门一个字节都不变。
  const dFocused = harness({ platform: 'darwin', focused: true })
  const rf = await dFocused.notifier.notifyRunDone({ sessionId: 'sess-mac-f', title: 'x', ok: true, turnId: 'run-mac-f' })
  check('darwin: a focused window is still skipped before electron', rf.reason === 'focused' && dFocused.spy.created.length === 0 && dFocused.loaderCalls() === 0, JSON.stringify(rf))
  check('darwin: a focused skip is not marked degraded', rf.degraded !== true, JSON.stringify(rf))

  const dUnsup = harness({ platform: 'darwin', supported: false })
  dUnsup.focus(false)
  const ru = await dUnsup.notifier.notifyRunDone({ sessionId: 'sess-mac-u', title: 'x', ok: true, turnId: 'run-mac-u' })
  check('darwin: an unsupported service still reports unsupported (not degraded)', ru.reason === 'unsupported' && ru.degraded !== true, JSON.stringify(ru))

  // 非 darwin：结果形状与 #183/#177 时期**逐字节**相同（没有 degraded 键、没有新 warn）。
  const lx = harness({ platform: 'linux' })
  lx.focus(false)
  const rl = await lx.notifier.notifyRunDone({ sessionId: 'sess-linux', title: 'x', ok: true, turnId: 'run-linux' })
  check(
    'linux: the result stays exactly {notified:true} (no degraded key)',
    rl.notified === true && Object.keys(rl).join(',') === 'notified',
    JSON.stringify(rl),
  )
  check('linux: no darwin diagnostic warn', lx.warns.length === 0, JSON.stringify(lx.warns))
}

// ── 结果 ───────────────────────────────────────────────────────────────────
if (failures > 0) {
  console.error(`\n${failures} FAILED`)
  process.exit(1)
}
console.log('\nall good')
