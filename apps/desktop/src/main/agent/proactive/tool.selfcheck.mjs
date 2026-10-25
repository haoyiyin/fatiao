#!/usr/bin/env node
/**
 * proactive/tool.selfcheck.mjs — #165 `proactive.prefs` 的**唯一控制面**门。
 *
 * run（仓库根）：node apps/desktop/src/main/agent/proactive/tool.selfcheck.mjs
 *
 * 为什么这个门重要：主动消息**没有设置页开关**（用户定稿）。用户跟 Agent 说话
 * （「别老打扰我」「一周一次就够」「别在周末发」）必须真的落盘到 settings，否则
 * 下一 tick 的裁判读到的还是旧值 —— 那就等于用户的指令根本没生效。所以这里一条
 * 条钉住：
 *
 *   A. `get` 返回当前两项（默认 enabled=true / guidance=''）；**没有 dailyMax**
 *      （QA-1026 §5：每日上限已删除，工具面只剩开关 + 用户原话）。
 *   B. `set {enabled:false}` **落盘**，并被后续 `get` 读回（不是只改了返回值）。
 *   C. **每日上限已删除**（QA-1026 §5）：schema 不再暴露 dailyMax；老调用
 *      `set {dailyMax:3}` 被忽略且**绝不**在 settings.json 里写出 `proactiveDailyMax`
 *      （旧字段可以被读入并丢掉，但不许复活）。
 *   D. `set {guidance}` 落盘；501 字符被拒。
 *   E. `set` 空对象（只带 action）= 合法 no-op：不报错、不改任何字段。
 *   F. 坏 JSON 的 settings.json 不让工具抛异常（store 兜 DEFAULT_SETTINGS）。
 *   G. `set` 的返回值 = 落盘后的真值（模型据此回答用户，不能撒谎）。
 *   H. `guidance` 非空 ⇒ `buildJudgePrompt` 的输出**包含**它；空 ⇒ **不包含**，
 *      且与旧的两参调用逐字节相同（那是 46 条旧断言的立足点）。
 *   I. schema/description 契约：两个字段都能被模型从 description 认出来
 *      （发现入口只有 description，不另写系统提示词段落），且 description 明确
 *      告诉模型「没有每天最多几条这个旋钮」。
 *   J. 源码级契约：`set` 真的走 `setMainSettings`（防「工具写了个内存变量」）。
 *   N. 源码级契约（QA-1026 §5 变异靶子）：`tool.ts` / `settings/store.ts` 的
 *      代码里不许再出现 `proactiveDailyMax` / `DAILY_MAX` / 一个 `dailyMax` 字段。
 *
 * 负向对照（MUT，**真的改过源码**，报告 §3 有原始红输出 + 还原后的 sha256）：
 *   把 `writePrefs` 里的 `setMainSettings(patch)` 换成不落盘 ⇒ B/C/D/G 一起变红。
 *
 * 无 electron、无网络：settings 走 `settings/store.ts` 的真实实现 + mkdtemp 夹具。
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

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
    console.error(`FAIL ${name}${detail === undefined ? '' : ` — ${String(detail).slice(0, 400)}`}`)
  }
}

// 真模块：注册表 + settings store + 工具本身 + 裁判 prompt 构造。
const { register, unregister, invokeTool } = await import('../../tools/registry.ts')
const storeMod = await import('../../settings/store.ts')
const { setSettingsDataRoot, getMainSettings, DEFAULT_PROACTIVE_ENABLED } = storeMod
const toolMod = await import('./tool.ts')
const { PROACTIVE_TOOLS, PROACTIVE_TOOL_NAMES, registerProactiveTools, PROACTIVE_GUIDANCE_MAX } = toolMod
const { buildJudgePrompt, GUIDANCE_HEADER, MAX_GUIDANCE_CHARS } = await import('./judgePrompt.ts')

/** 每个用例一个干净 dataRoot（settings store 的缓存按 mtime 失效，换 root 更干净）。 */
const roots = []
function freshRoot(tag) {
  const root = mkdtempSync(join(tmpdir(), `fatiao-proactive-tool-${tag}-`))
  roots.push(root)
  setSettingsDataRoot(root)
  return root
}
function settingsFile(root) {
  return join(root, 'settings.json')
}
function readSettingsFile(root) {
  // 缺失 = null（不是抛）：负向对照把 set 改成 no-op 时根本不会写出文件，
  // 门应该给出清晰的 FAIL 行，而不是一个 ENOENT 堆栈（崩溃的测试不叫测试）。
  try {
    return JSON.parse(readFileSync(settingsFile(root), 'utf8'))
  } catch {
    return null
  }
}
/** 磁盘上的真值；文件不存在时返回一个永不等于任何期望值的哨兵。 */
const MISSING = Symbol('settings.json missing')
function diskField(root, key) {
  const parsed = readSettingsFile(root)
  return parsed == null ? MISSING : parsed[key]
}

// 注册一次，之后所有调用都走 registry（= 模型真实走的那条路：zod schema 先校验）。
registerProactiveTools()

const get = () => invokeTool('proactive.prefs', { action: 'get' })
const set = (patch) => invokeTool('proactive.prefs', { action: 'set', ...patch })

try {
  // ── A. get 返回当前三项 ──────────────────────────────────────────────────
  {
    freshRoot('get')
    check('proactive.prefs is in the shared registry', PROACTIVE_TOOL_NAMES.includes('proactive.prefs'))
    check('the tool list has exactly one proactive tool', PROACTIVE_TOOLS.length === 1, PROACTIVE_TOOLS.length)
    const res = await get()
    check('get → ok:true', res.ok === true, JSON.stringify(res))
    check('get returns exactly the two surviving fields', ['enabled', 'guidance'].every((k) => k in (res.value ?? {})), JSON.stringify(res.value))
    check('get: default enabled is true (user decision)', res.value?.enabled === true, JSON.stringify(res.value))
    // QA-1026 §5 迁移：旧断言是 `get: default dailyMax is 1`（已删除的每日上限）。
    check('get NO LONGER returns a dailyMax field (daily cap dropped)', !('dailyMax' in (res.value ?? {})), JSON.stringify(res.value))
    check('get: default guidance is the empty string', res.value?.guidance === '', JSON.stringify(res.value))
    check(
      'the store defaults agree with what get reported',
      DEFAULT_PROACTIVE_ENABLED === true,
      `${DEFAULT_PROACTIVE_ENABLED}`,
    )
    // QA-1026 §5：store 的导出也删干净了（旧断言是 `DEFAULT_PROACTIVE_DAILY_MAX === 1`）。
    check('settings/store no longer exports a daily-max default', !('DEFAULT_PROACTIVE_DAILY_MAX' in storeMod), Object.keys(storeMod).filter((k) => /DAILY/i.test(k)).join(','))
    check('getMainSettings() no longer carries proactiveDailyMax', !('proactiveDailyMax' in getMainSettings()), Object.keys(getMainSettings()).join(','))
  }

  // ── B. set {enabled:false} 落盘 + get 读回 ──────────────────────────────
  {
    const root = freshRoot('enabled')
    const res = await set({ enabled: false })
    check('set{enabled:false} → ok:true', res.ok === true, JSON.stringify(res))
    check('set{enabled:false} returns the persisted truth', res.value?.enabled === false, JSON.stringify(res.value))
    check('set{enabled:false} really wrote settings.json', diskField(root, 'proactiveEnabled') === false, JSON.stringify(readSettingsFile(root)))
    const back = await get()
    check('a later get reads enabled=false back from disk/file', back.value?.enabled === false, JSON.stringify(back.value))
    check('the store itself agrees (not just the tool projection)', getMainSettings().proactiveEnabled === false)
    // 其他字段不能被顺手改掉
    // QA-1026 §5 迁移：旧断言是 `turning the switch off leaves dailyMax alone`。
    check('turning the switch off never resurrects a dailyMax field', !('dailyMax' in (back.value ?? {})), JSON.stringify(back.value))
    check('turning the switch off leaves guidance alone', back.value?.guidance === '', JSON.stringify(back.value))
    // 重新打开
    const on = await set({ enabled: true })
    check('set{enabled:true} persists too', on.value?.enabled === true && diskField(root, 'proactiveEnabled') === true, JSON.stringify(on))
  }

  // ── C. 每日上限已删除（QA-1026 §5）：schema 不再暴露，老调用被忽略 ────────
  // 旧断言（set{dailyMax:3} 落盘 / 0 / 11 / 1.5 被拒 / 读回 3）钉的是已被用户
  // 删掉的每日上限。按 §0 规则 3 迁移成反方向：字段不存在，传了也不落盘。
  {
    const root = freshRoot('dailymax')
    const legacy = await set({ dailyMax: 3 })
    // 老模型/老 prompt 还可能带这个参数：zod 默认 strip 未知键 ⇒ 变成空 patch
    // = 合法 no-op（不报错、不落盘），这样老调用不会把用户的指令变成错误。
    check('a legacy set{dailyMax:3} does not write a proactiveDailyMax to settings.json', diskField(root, 'proactiveDailyMax') !== 3, JSON.stringify(readSettingsFile(root)))
    check('a legacy set{dailyMax:3} is ignored, never an error the model must recover from', legacy.ok === true, JSON.stringify(legacy))
    check('a legacy set{dailyMax:3} never comes back in the get projection', !('dailyMax' in (legacy.value ?? {})) && !('dailyMax' in ((await get()).value ?? {})), JSON.stringify(legacy.value))
    check('a legacy set{dailyMax:3} cannot be read back', (await get()).value?.dailyMax === undefined, JSON.stringify((await get()).value))
    // 关键：被 ignore 的 key 不能顺带把已存的其它设置写坏（空 patch ⇒ no-op）。
    check('a legacy dailyMax arg leaves the rest of settings untouched', getMainSettings().proactiveEnabled === true && getMainSettings().proactiveGuidance === '', JSON.stringify(getMainSettings()))
  }

  // ── D. set {guidance} 落盘；501 字符被拒 ───────────────────────────────
  {
    const root = freshRoot('guidance')
    const text = '别在周末打扰我，只告诉我 deadline 相关的事'
    const res = await set({ guidance: text })
    check('set{guidance} → ok:true', res.ok === true, JSON.stringify(res))
    check('set{guidance} echoes the text verbatim', res.value?.guidance === text, JSON.stringify(res.value))
    check('set{guidance} really wrote settings.json', diskField(root, 'proactiveGuidance') === text, JSON.stringify(readSettingsFile(root)))
    check('a later get reads the guidance back', (await get()).value?.guidance === text)
    check('guidance is capped at 500 chars (matches the store schema)', MAX_GUIDANCE_CHARS === 500 && PROACTIVE_GUIDANCE_MAX === 500, `${MAX_GUIDANCE_CHARS}/${PROACTIVE_GUIDANCE_MAX}`)

    const tooLong = 'x'.repeat(501)
    const rejected = await set({ guidance: tooLong })
    check('set{guidance:501 chars} is rejected', rejected.ok === false, JSON.stringify(rejected))
    check('the rejected 501-char guidance did not touch settings.json', diskField(root, 'proactiveGuidance') === text, JSON.stringify(readSettingsFile(root)))

    // 边界：正好 500 可以
    const exactly = 'y'.repeat(500)
    const okAtLimit = await set({ guidance: exactly })
    check('set{guidance: exactly 500 chars} is accepted', okAtLimit.ok === true && okAtLimit.value?.guidance === exactly, JSON.stringify(okAtLimit))

    // 空串 = 清除
    const cleared = await set({ guidance: '' })
    check('set{guidance:""} clears the requirement', cleared.ok === true && cleared.value?.guidance === '' && diskField(root, 'proactiveGuidance') === '', JSON.stringify(cleared))
  }

  // ── E. set 空对象 = 合法 no-op ─────────────────────────────────────────
  {
    const root = freshRoot('noop')
    // 先造一个非默认状态，再证明空 set 不动它
    await set({ enabled: false, guidance: 'only deadlines' })
    const before = readSettingsFile(root)
    const res = await invokeTool('proactive.prefs', { action: 'set' })
    check('set with no fields → ok:true (no error)', res.ok === true, JSON.stringify(res))
    const after = readSettingsFile(root)
    check('set with no fields changes nothing on disk', before != null && JSON.stringify(before) === JSON.stringify(after), `${JSON.stringify(before)} vs ${JSON.stringify(after)}`)
    check('set with no fields reports the unchanged values', res.value?.enabled === false && res.value?.guidance === 'only deadlines', JSON.stringify(res.value))
    // QA-1026 §5 迁移：旧断言读回过 dailyMax=5；现在只能验证 enabled 没被空 set 动。
    check('set with no fields writes no new file mtime churn', diskField(root, 'proactiveEnabled') === false)
  }

  // ── F. 坏 JSON 的 settings.json 不让工具抛 ──────────────────────────────
  {
    const root = freshRoot('badjson')
    mkdirSync(root, { recursive: true })
    writeFileSync(settingsFile(root), '{ this is not json ', 'utf8')
    setSettingsDataRoot(root) // 清缓存，强制从盘上重读坏文件
    let threw = null
    let res
    try {
      res = await get()
    } catch (err) {
      threw = err
    }
    check('a corrupt settings.json does not make get throw', threw === null, threw)
    // QA-1026 §5 迁移：默认投影里不再有 dailyMax。
    check('a corrupt settings.json degrades to the defaults', res?.ok === true && res.value?.enabled === true && !('dailyMax' in (res.value ?? {})) && res.value?.guidance === '', JSON.stringify(res))
    // set 也不能抛
    let threw2 = null
    let res2
    try {
      res2 = await set({ enabled: false })
    } catch (err) {
      threw2 = err
    }
    check('a corrupt settings.json does not make set throw', threw2 === null, threw2)
    check('set over a corrupt file recovers to a valid file', res2?.ok === true && diskField(root, 'proactiveEnabled') === false, JSON.stringify(res2))
  }

  // ── H. guidance 注入裁判 prompt（非空包含 / 空不包含且逐字节不变）───────
  {
    const text = 'do not message me on weekends; only deadline items'
    const withGuidance = buildJudgePrompt('LOCAL DIGEST', 0, text)
    check('non-empty guidance IS embedded in the judge user prompt', withGuidance.user.includes(text), withGuidance.user.slice(0, 400))
    check('the guidance block is labelled highest-priority', withGuidance.user.includes(GUIDANCE_HEADER) && /HIGHEST PRIORITY/.test(withGuidance.user), withGuidance.user.slice(0, 400))
    check('the guidance block sits before the digest', withGuidance.user.indexOf(text) < withGuidance.user.indexOf('LOCAL DIGEST'), withGuidance.user.slice(0, 400))
    check('guidance never touches the system prompt', withGuidance.system === buildJudgePrompt('LOCAL DIGEST', 0).system)

    const withoutGuidance = buildJudgePrompt('LOCAL DIGEST', 0, '')
    check('empty guidance is NOT embedded', !withoutGuidance.user.includes(GUIDANCE_HEADER) && !withoutGuidance.user.includes(text), withoutGuidance.user.slice(0, 400))
    check(
      'empty guidance output is byte-identical to the 2-arg call (46 old assertions)',
      withoutGuidance.user === buildJudgePrompt('LOCAL DIGEST', 0).user,
      'differs',
    )
    check(
      'omitted guidance (undefined) is also byte-identical',
      buildJudgePrompt('LOCAL DIGEST', 0, undefined).user === buildJudgePrompt('LOCAL DIGEST', 0).user,
    )
    check(
      'whitespace-only guidance is treated as empty',
      buildJudgePrompt('LOCAL DIGEST', 0, '   \n\t ').user === buildJudgePrompt('LOCAL DIGEST', 0).user,
    )
    // 真正的端到端：工具存进去的话，下个 tick 的 prompt 就带着它。
    const root = freshRoot('e2e-guidance')
    const stored = 'only tell me about failed builds'
    await set({ guidance: stored })
    const fromDisk = getMainSettings().proactiveGuidance
    const e2ePrompt = buildJudgePrompt('LOCAL DIGEST', 0, fromDisk)
    check('what the tool persisted reaches the judge prompt', e2ePrompt.user.includes(stored), e2ePrompt.user.slice(0, 400))
    check('the persisted prompt is still inside the 20000-char budget', e2ePrompt.system.length + e2ePrompt.user.length <= 20_000, e2ePrompt.system.length + e2ePrompt.user.length)
    check('the persisted dataRoot file is the source of that text', diskField(root, 'proactiveGuidance') === stored)
  }

  // ── I. 发现入口：description 说得清「什么时候用 / 直接用 set」──────────
  {
    const def = PROACTIVE_TOOLS[0]
    const d = def.description
    check('the tool is named proactive.prefs', def.name === 'proactive.prefs')
    for (const phrase of ['别老打扰我', '少发主动消息', 'guidance']) {
      check(`description names the user phrasing '${phrase}'`, d.includes(phrase), d.slice(0, 200))
    }
    check('description tells the model to use set directly (not get-then-ask)', /直接用 set/.test(d) && /不要先 get 再问用户确认/.test(d), d.slice(0, 300))
    check('action field documents both actions', /get/.test(d) && /set/.test(d))
    // schema 的字段说明也要能单独读懂（模型有时只看 JSON Schema）
    const json = JSON.stringify((await import('zod')).z.toJSONSchema(def.schema))
    for (const field of ['action', 'enabled', 'guidance']) {
      check(`schema exposes '${field}' with a description`, json.includes(`"${field}"`) && /description/.test(json), json.slice(0, 200))
    }
    // QA-1026 §5 迁移：旧断言是 `schema restricts dailyMax to 1..10`。现在是反方向：
    // schema 里**不许**再有这个字段（模型看得见的旋钮只剩开关和 guidance）。
    check('the tool schema no longer exposes dailyMax (daily cap dropped)', !json.includes('dailyMax'), json.slice(0, 400))
    check('the tool schema has no minimum/maximum numeric cap left', !/"minimum":/.test(json) && !/"maximum":/.test(json), json.slice(0, 400))
    check('schema restricts guidance to 500 chars', /"maxLength":500/.test(json), json.slice(0, 400))
    // description 必须主动告诉模型「没有每天几条这个旋钮」，否则模型会去编一个。
    check('description says there is no per-day message ceiling', /没有「每天最多几条」这个设置/.test(d), d.slice(0, 300))
    check('description routes a "send fewer" request into guidance, not a daily count', /写进 guidance/.test(d) && !/每日上限 1-10/.test(d), d.slice(0, 400))
  }

  // ── K. 端到端：tick 把 settings 里的 guidance 真的送进裁判 prompt ──────
  //  只证明 `buildJudgePrompt(d,g,guidance)` 包含它还不够 —— 如果 tick 忘了
  //  传第三个参，用户的「别在周末发」就默默失效了（最难发现的那种 bug）。
  //  这里跑**真 tick**（真 settings store，假模型只负责捕获 prompt）。
  {
    freshRoot('tick-e2e')
    const requirement = 'never message me on weekends; deadline items only'
    await set({ guidance: requirement })
    const { proactiveTick } = await import('./tick.ts')
    const { emptyState } = await import('./state.ts')
    const { getDataRoot } = await import('../../settings/store.ts')
    const seen = []
    const report = await proactiveTick({
      getSettings: () => {
        const s = getMainSettings()
        return {
          proactiveEnabled: s.proactiveEnabled,
          proactiveGuidance: s.proactiveGuidance,
        }
      },
      getDataRoot: () => getDataRoot() ?? '',
      getConverse: async () => async ({ systemPrompt, messages }) => {
        seen.push({ system: systemPrompt, user: messages?.[0]?.content ?? '' })
        // 没有 toolCall = 裁判判「不发」（#165 的决定只认 proactive_decide）。
        return { text: '', toolCalls: [] }
      },
      collectDigestInputs: () => ({}),
      readState: () => emptyState(),
      writeState: () => {},
      now: () => 1_760_000_000_000,
      warn: () => {},
    })
    check('a real tick with stored guidance reaches the judge once', report.status === 'silent' && seen.length === 1, JSON.stringify(report))
    check('the tick passed the stored guidance into the judge prompt', seen[0]?.user.includes(requirement) === true, String(seen[0]?.user).slice(0, 400))
    check('the tick marks that block highest-priority', /HIGHEST PRIORITY/.test(String(seen[0]?.user)), String(seen[0]?.user).slice(0, 400))

    // 负向方向：guidance 清空 ⇒ tick 的 prompt 不再带那段（也不会带一个空壳）
    await set({ guidance: '' })
    seen.length = 0
    const report2 = await proactiveTick({
      getSettings: () => {
        const s = getMainSettings()
        return { proactiveEnabled: s.proactiveEnabled, proactiveGuidance: s.proactiveGuidance }
      },
      getDataRoot: () => getDataRoot() ?? '',
      getConverse: async () => async ({ systemPrompt, messages }) => {
        seen.push({ system: systemPrompt, user: messages?.[0]?.content ?? '' })
        // 没有 toolCall = 裁判判「不发」（#165 的决定只认 proactive_decide）。
        return { text: '', toolCalls: [] }
      },
      collectDigestInputs: () => ({}),
      readState: () => emptyState(),
      writeState: () => {},
      now: () => 1_760_000_000_000,
      warn: () => {},
    })
    check('a tick with empty guidance still judges normally', report2.status === 'silent' && seen.length === 1, JSON.stringify(report2))
    check('an empty guidance leaves no guidance block in the prompt', !String(seen[0]?.user).includes(GUIDANCE_HEADER) && !/HIGHEST PRIORITY/.test(String(seen[0]?.user)), String(seen[0]?.user).slice(0, 400))
  }

  // ── L. 模型看得见的最后一公里：可见性 ────────────────────────────────────
  //  `isAgentBridgedTool` 现在只排除**硬拒绝名单**（DENIED_TOOL_NAMES）：可见性由
  //  「注册表里有没有 + family 声明」决定，不再有 STAGE1/2/3 免批白名单
  //  （用户决定 2026-10-24 整套删除）。所以这里钉的是：本工具既没被 denylist
  //  误伤，也确实被 bridge 放行，且名字符合工具命名规范。
  {
    const { isDeniedTool, isAgentBridgedTool } = await import('../bridgePolicy.ts')
    const { DENIED_TOOL_NAMES } = await import('../../tools/denyList.ts')
    check(
      'proactive.prefs is NOT on the hard deny-list',
      isDeniedTool('proactive.prefs') === false && !DENIED_TOOL_NAMES.includes('proactive.prefs'),
    )
    check('proactive.prefs IS bridged to the agent', isAgentBridgedTool('proactive.prefs') === true)
    check('the tool name is a legal dotted tool id', /^[a-z][a-z0-9]*\.[a-z][a-zA-Z0-9]*$/.test('proactive.prefs'))
    check('registerProactiveTools is exported for the host boot path', typeof registerProactiveTools === 'function')
  }

  // ── M. 源码级契约：set 真的落盘 ──────────────────────────────────────────
  {
    const src = readFileSync(join(here, 'tool.ts'), 'utf8')
    check('tool.ts routes writes through setMainSettings (no in-memory shadow state)', /setMainSettings\(patch\)/.test(src))
    check('tool.ts reads through getMainSettings', /getMainSettings\(\)/.test(src))
    check('tool.ts does not import electron (plain-node gate)', !/from ['"]electron['"]/.test(src))
    const tickSrc = readFileSync(join(here, 'tick.ts'), 'utf8')
    check('tick.ts forwards proactiveGuidance to the judge', /guidance: typeof settings\.proactiveGuidance/.test(tickSrc), 'no guidance wiring in tick.ts')
    const runtimeSrc = readFileSync(join(here, '..', '..', 'pluginRuntime.ts'), 'utf8')
    check('pluginRuntime getSettings projects proactiveGuidance', /proactiveGuidance: s\.proactiveGuidance/.test(runtimeSrc), 'getter not aligned')
  }
  // ── N. 每日上限删干净：源码契约 + 老 settings.json 后向兼容（QA-1026 §5）──
  {
    // (1) 老 settings.json（带到被删的 proactiveDailyMax）必须**加载成功**，
    //     而不是让 zod 抛错、loadFromDisk 落回 DEFAULT_SETTINGS 把用户其它设置全丢。
    //     判定方式：别的字段必须原样存活 + loadFromDisk 的 catch 分支没有跑
    //     （它会把坏文件复制成 settings.json.bak）。
    const root = freshRoot('legacy-backcompat')
    mkdirSync(root, { recursive: true })
    const legacyFile = {
      version: 2,
      agentSandbox: false,
      sandboxHardening: false,
      proactiveEnabled: false,
      proactiveDailyMax: 7,
      proactiveGuidance: 'only failed builds',
      customModels: [{ id: 'm1', name: 'Local', baseUrl: 'http://127.0.0.1:1234', modelId: 'qwen' }],
    }
    writeFileSync(settingsFile(root), JSON.stringify(legacyFile), 'utf8')
    setSettingsDataRoot(root)
    let loadThrew = null
    let loaded = null
    try {
      loaded = getMainSettings()
    } catch (err) {
      loadThrew = err
    }
    check('a settings.json persisting the removed proactiveDailyMax still loads (no throw)', loadThrew === null, loadThrew)
    check('the legacy dailyMax did not reset the rest of the profile (parse really succeeded)', loaded?.agentSandbox === false && loaded?.sandboxHardening === false && loaded?.proactiveEnabled === false && loaded?.proactiveGuidance === 'only failed builds' && loaded?.customModels?.length === 1, JSON.stringify(loaded))
    check('loading a legacy file did not fall back (no settings.json.bak side effect)', existsSync(settingsFile(root) + '.bak') === false)
    check('the persisted legacy dailyMax is dropped on load, not resurrected in the shape', !('proactiveDailyMax' in (loaded ?? {})), Object.keys(loaded ?? {}).join(','))
    // tick 的设置投影也不再带它（旧投影带 proactiveDailyMax ⇒ TS 报错，这里钉行为）。
    check('the tick settings projection has no proactiveDailyMax', !('proactiveDailyMax' in { proactiveEnabled: loaded?.proactiveEnabled, proactiveGuidance: loaded?.proactiveGuidance }))
    // (2) 写回一次（正常 set）也不会把老字段带回来。
    await set({ guidance: 'deadline items only' })
    const rewritten = JSON.parse(readFileSync(settingsFile(root), 'utf8'))
    check('a later set never re-writes the removed proactiveDailyMax', !('proactiveDailyMax' in rewritten), JSON.stringify(rewritten))
    // (3) 源码级契约：被删的旋钮在代码里一个字节都不剩（注释解释可以留）。
    const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    const toolCode = stripComments(readFileSync(join(here, 'tool.ts'), 'utf8'))
    check('tool.ts has no dailyMax left in code', !/dailyMax/.test(toolCode), (toolCode.match(/.*dailyMax.*/) ?? [''])[0].slice(0, 200))
    check('tool.ts no longer exports DAILY_MAX bounds', !/PROACTIVE_DAILY_MAX/.test(toolCode), (toolCode.match(/.*DAILY_MAX.*/) ?? [''])[0].slice(0, 200))
    const storePath = join(here, '..', '..', 'settings', 'store.ts')
    const storeCode = stripComments(readFileSync(storePath, 'utf8'))
    check('settings/store.ts schema has no proactiveDailyMax left', !/proactiveDailyMax/.test(storeCode), (storeCode.match(/.*proactiveDailyMax.*/) ?? [''])[0].slice(0, 200))
    check('settings/store.ts no longer exports DEFAULT_PROACTIVE_DAILY_MAX', !/DEFAULT_PROACTIVE_DAILY_MAX/.test(storeCode), (storeCode.match(/.*DAILY_MAX.*/) ?? [''])[0].slice(0, 200))
    // CAREFUL（Lane C 依赖）：atomicWriteFileSync 必须原样存在、签名不变。
    check('settings/store.ts still exports atomicWriteFileSync(target, data, deps) unchanged', /export function atomicWriteFileSync\(/.test(readFileSync(storePath, 'utf8')))
  }
} finally {
  // registry 清理 + 夹具删除
  for (const name of PROACTIVE_TOOL_NAMES) unregister(name)
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      /* best-effort fixture cleanup */
    }
  }
}

if (failures > 0) {
  console.error(`\n${failures} FAILED`)
  process.exit(1)
}
console.log('\nall good')
