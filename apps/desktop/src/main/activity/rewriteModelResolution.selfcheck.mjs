#!/usr/bin/env node
/**
 * rewriteModelResolution.selfcheck — QA-1029c #197 的第一个问题，**从代码里回答**：
 *
 *   「一个 `auth:"public"` 的 `plugin_*` provider，到底会不会在
 *     `resolveRefineModel()` 的 `hasConfiguredAuth` 检查之前进到
 *     `snapshot.configuredProviders` 里？」
 *
 * run（两种跑法都吃）:
 *   node apps/desktop/src/main/activity/rewriteModelResolution.selfcheck.mjs
 *   node --import tsx apps/desktop/src/main/activity/rewriteModelResolution.selfcheck.mjs
 *
 * 打的是**真**链路，没有一行是猜的：
 *   设置（真 settings.json 文件） → 真 `listEnabledPluginProviders`（真 pack 目录）
 *   → 真 `createRunModelRuntime` → 真 `ensureCustomProvidersRegistered`
 *   → 真 `registerProvider` / `setRuntimeApiKey` → 真 pi `ModelRuntime.hasConfiguredAuth`
 *   → 真 `makeRefineCompleteSimple()`（`resolveRefineModel` 的唯一出口）。
 * 只有「模型网络请求」不存在（`PI_OFFLINE=1`，我们从没走到 completeSimple）。
 *
 * 结论（本文件钉住的就是这个）：**NOT-THE-BLOCKER**。
 * 一条 `auth:"public"`（或缺省的）`plugin_*` provider 在
 * `agent/modelAuth.ts:444-445` 被 `setRuntimeApiKey(row.id, 'public')`，
 * 而 pi 的 `setRuntimeApiKey` 自己就把 id 塞进 `snapshot.configuredProviders`
 * （`node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js:264-276`），
 * 所以 `refineOnceLlm.ts:139` 的 `hasConfiguredAuth` 是 **true**，
 * `makeRefineCompleteSimple()` 返回函数，不是 null。
 *
 * 负向对照（改坏什么 → 哪条红）：
 *   - 把 `modelAuth.ts:444` 的 `auth === 'public'` 分支删掉（public 不再
 *     `setRuntimeApiKey`）⇒ ①「public ⇒ hasConfiguredAuth true」+ ①「public ⇒
 *     makeRefineCompleteSimple 不是 null」红（这就把 #197 的第二个假设变成真的）。
 *   - 把 `ensureCustomProvidersRegistered(runtime, dataRoot)`（refineOnceLlm.ts:132）
 *     换成 `ensureCustomProvidersRegistered(runtime)`（用错 dataRoot）⇒ ① 红。
 *   - 把 setRuntimeApiKey 的值改成空串 ⇒ ①「runtime key 是 'public'」红。
 */
process.env['PI_OFFLINE'] = '1'

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'

// `@fatiao/shared` 是 workspace 包，普通 node 解析不到包名；且它的源码用无扩展名
// 相对 import。规则照 activityIpc.selfcheck.mjs（两片源码都要补 .ts）。
const SHARED_INDEX = new URL('../../../../../packages/shared/src/index.ts', import.meta.url).href
const REWRITE_ROOTS = ['/apps/desktop/', '/packages/shared/src/']
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') return { url: SHARED_INDEX, shortCircuit: true }
    const parent = context.parentURL ?? ''
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mts|mjs|cjs|js|json)$/.test(specifier) &&
      !parent.includes('/node_modules/') &&
      REWRITE_ROOTS.some((root) => parent.includes(root))
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const here = dirname(fileURLToPath(import.meta.url))

let passed = 0
let failed = 0
function check(name, ok, detail) {
  if (ok) {
    passed++
    console.log(`PASS ${name}`)
  } else {
    failed++
    console.log(`FAIL ${name}${detail === undefined ? '' : ` — ${String(detail).slice(0, 400)}`}`)
  }
}

// 无 keyring 的机器上 sealed store 也要能工作（同 pluginProvidersOAuth.selfcheck）。
const { setSecretBackendForTest } = await import('../agent/credentials/secretBox.ts')
const KEY = 0x22
setSecretBackendForTest({
  available: () => true,
  encrypt: (plain) => {
    const b = Buffer.from(plain, 'utf8')
    const out = Buffer.alloc(b.length)
    for (let i = 0; i < b.length; i++) out[i] = b[i] ^ KEY
    return Buffer.concat([Buffer.from('KXNPLG'), out])
  },
  decrypt: (sealed) => {
    if (sealed.subarray(0, 6).toString('utf8') !== 'KXNPLG') throw new Error('bad magic')
    const body = sealed.subarray(6)
    const out = Buffer.alloc(body.length)
    for (let i = 0; i < body.length; i++) out[i] = body[i] ^ KEY
    return out.toString('utf8')
  },
})

const roots = []
/**
 * 一个真的 data root：真的 pack 目录（plugin.json + provider.json，与随包发布的
 * `resources/plugins/provider-*` 同形）、真的 settings.json，且**没有**任何凭据。
 */
function fixture({ provider }) {
  const slug = 'probe-pack'
  const providerId = `plugin_${slug}`
  const root = mkdtempSync(join(tmpdir(), 'fatiao-rewrite-model-'))
  roots.push(root)
  const pluginDir = join(root, 'agent', 'plugins', slug)
  mkdirSync(pluginDir, { recursive: true })
  writeFileSync(
    join(pluginDir, 'plugin.json'),
    JSON.stringify({
      id: slug,
      name: 'Probe',
      version: '1.0.0',
      api: 2,
      bricks: ['provider'],
      capabilities: { defaultModel: { providerId, modelId: 'm1' } },
    }),
    'utf8',
  )
  writeFileSync(
    join(pluginDir, 'provider.json'),
    JSON.stringify({
      baseUrl: 'https://example.invalid/v1',
      ...provider,
      models: [{ id: 'm1', name: 'M1', contextWindow: 64000, maxTokens: 4096 }],
    }),
    'utf8',
  )
  writeFileSync(
    join(root, 'settings.json'),
    JSON.stringify({ llmProvider: providerId, llmModel: 'm1', lastModel: { providerId, modelId: 'm1' } }),
    'utf8',
  )
  return { root, slug, providerId }
}

const settingsStore = await import('../settings/store.ts')
const modelAuth = await import('../agent/modelAuth.ts')
const { listEnabledPluginProviders } = await import('../pluginsStore.ts')
const { makeRefineCompleteSimple } = await import('../agent/refineOnceLlm.ts')
// Deterministic offline DNS: the fixture host is `.invalid`, so the real
// resolver would fail closed in `assertResolvedIp` before registration. Use the
// production test seam (same as modelAuth.modelsSync.selfcheck) with a public
// IP; the SSRF guard itself stays untouched.
const { setDnsLookupForTest } = await import('../tools/urlGuard.ts')
setDnsLookupForTest(async () => ['93.184.216.34'])

/** 走一遍生产路径：settings → runtime → 注册 → 认证 → resolveRefineModel。 */
async function walk({ provider }) {
  const f = fixture({ provider })
  settingsStore.setSettingsDataRoot(f.root)
  process.env['FATIAO_DATA_ROOT'] = f.root
  modelAuth.setModelAuthDataRoot(f.root)
  const enabled = listEnabledPluginProviders(f.root)
  const runtime = await modelAuth.createRunModelRuntime(f.root)
  const refine = await makeRefineCompleteSimple()
  return {
    ...f,
    enabled: enabled.length,
    /** `provider.auth` 在 store 里被规范化掉了：public 是**缺省**，不落字段。 */
    storedAuth: enabled[0]?.provider.auth,
    registered: runtime.getProviders().some((p) => p.id === f.providerId),
    hasConfiguredAuth: runtime.hasConfiguredAuth(f.providerId),
    hasModel: !!runtime.getModel(f.providerId, 'm1'),
    refineIsNull: refine === null,
    /** 真去问 runtime 要一次这个 provider 的解析结果（`resolveProviderAuth` 的出口）。 */
    resolvedKey: await (async () => {
      try {
        const auth = await runtime.getAuth(f.providerId)
        return auth?.auth?.apiKey
      } catch {
        return undefined
      }
    })(),
    authStatus: (() => {
      try {
        return runtime.getProviderAuthStatus(f.providerId)
      } catch {
        return undefined
      }
    })(),
  }
}

try {
  // ── ① 主问题：auth:"public" 的 plugin_* 在 hasConfiguredAuth 之前就进 snapshot ──
  //
  // 逐跳（可对照源码）：
  //   1. `settings.json` 的 llmProvider = plugin_<slug>     ← 本 fixture 写入
  //   2. refineOnceLlm.ts:120-128 读 settings ⇒ override
  //   3. refineOnceLlm.ts:130 createRunModelRuntime(dataRoot)
  //   4. modelAuth.ts:629 → ensureCustomProvidersRegistered(rt)（内层，null root）
  //   5. refineOnceLlm.ts:132 ensureCustomProvidersRegistered(runtime, dataRoot)（带 root）
  //   6. modelAuth.ts:329 listEnabledPluginProviders(root) ⇒ 这个 pack
  //   7. modelAuth.ts:421 rt.registerProvider('plugin_<slug>', cfg)
  //   8. modelAuth.ts:443-445 auth 缺省/public ⇒ rt.setRuntimeApiKey(id, 'public')
  //   9. pi model-runtime.js:264-276 setRuntimeApiKey ⇒ snapshot.configuredProviders.add(id)
  //  10. refineOnceLlm.ts:139 runtime.hasConfiguredAuth(provider) === true
  {
    const r = await walk({ provider: { auth: 'public' } })
    check(
      '① 逐跳①：pack 被 listEnabledPluginProviders 读到（真 pack 目录）',
      r.enabled === 1,
      `enabled=${r.enabled}`,
    )
    check(
      "① 逐跳②：store 把 public 规范化成「缺省」（provider.auth === undefined；modelAuth.ts:443 的 `?? 'public'` 兜住）",
      r.storedAuth === undefined,
      `storedAuth=${String(r.storedAuth)}`,
    )
    check(
      '① 逐跳③：模型真的注册进了 runtime（registerProvider 走到了）',
      r.registered === true && r.hasModel === true,
      JSON.stringify({ registered: r.registered, hasModel: r.hasModel }),
    )
    check(
      "① 逐跳④：runtime 里这个 provider 的凭据就是字面量 'public'（setRuntimeApiKey(row.id,'public') 走到了）",
      r.resolvedKey === 'public' && r.authStatus?.configured === true && r.authStatus?.source === 'runtime',
      JSON.stringify({ resolvedKey: r.resolvedKey, status: r.authStatus }),
    )
    check(
      '① 逐跳⑤：hasConfiguredAuth(plugin_*) === true ⇒ resolveRefineModel 的 auth 闸不拦它',
      r.hasConfiguredAuth === true,
      `hasConfiguredAuth=${r.hasConfiguredAuth}`,
    )
    check(
      '① 逐跳⑥：makeRefineCompleteSimple() 返回函数（不是 null）⇒ #197 不是「模型解析不出来」',
      r.refineIsNull === false,
      'refineOnceLlm.ts:139 returned null',
    )
  }

  // ── ② public 是缺省值：不写 auth 字段的 pack 也一样（多数公共线路即此形状）──
  {
    const r = await walk({ provider: {} })
    check(
      '② 没有 auth 字段（= 缺省 public）⇒ 同样注册 + hasConfiguredAuth true + refine 可用',
      r.enabled === 1 && r.registered === true && r.hasConfiguredAuth === true && r.refineIsNull === false,
      JSON.stringify({ enabled: r.enabled, registered: r.registered, auth: r.hasConfiguredAuth, refine: r.refineIsNull }),
    )
  }

  // ── ③ 对照组：真正需要 key 的 provider **仍然**被闸门拦（修复不许放宽）──
  //
  // `auth:"config-key"` 却没配 config ⇒ 没有 key ⇒ hasConfiguredAuth false ⇒
  // resolveRefineModel 返回 null。这条是「闸门仍然有效」的证据：将来若有人为了修
  // #197 把 hasConfiguredAuth 整个删掉，这条会红。
  {
    const r = await walk({ provider: { auth: 'config-key', apiKeyConfigKey: 'apiKey' } })
    check(
      '③ 对照：auth:"config-key" 且没有 key ⇒ hasConfiguredAuth false + refine 返回 null（闸门没被放宽）',
      r.hasConfiguredAuth === false && r.refineIsNull === true,
      JSON.stringify({ auth: r.hasConfiguredAuth, refineNull: r.refineIsNull }),
    )
  }

  // ── ④ 源码守卫：这条链路的**顺序**不许被改坏（repair 之后仍然成立）──
  {
    const refineSrc = readFileSync(join(here, '..', 'agent', 'refineOnceLlm.ts'), 'utf8')
    const authSrc = readFileSync(join(here, '..', 'agent', 'modelAuth.ts'), 'utf8')
    const registerAt = refineSrc.indexOf('await ensureCustomProvidersRegistered(runtime, dataRoot)')
    const vetoAt = refineSrc.indexOf('if (!runtime.hasConfiguredAuth(llm.provider)) return null')
    check(
      '④ refineOnceLlm：注册 plugin_* 的那一步在 hasConfiguredAuth 的否决之前',
      registerAt >= 0 && vetoAt >= 0 && registerAt < vetoAt,
      JSON.stringify({ registerAt, vetoAt }),
    )
    check(
      "④ modelAuth：public 分支给 runtime 塞的是字面量 'public'（不是空串 / 跳过）",
      /if \(auth === 'public'\) \{\s*\n\s*await rt\.setRuntimeApiKey\(row\.id, 'public'\)/.test(authSrc),
      'the public branch is missing or no longer sets a runtime key',
    )
    check(
      '④ modelAuth：provider.auth 缺省按 public 处理（`?? \'public\'`）',
      /const auth = row\.provider\.auth \?\? 'public'/.test(authSrc),
    )
  }
} finally {
  setDnsLookupForTest(null)
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    } catch {
      /* 临时目录清不掉不算失败 */
    }
  }
}

console.log(`\nrewriteModelResolution.selfcheck: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
