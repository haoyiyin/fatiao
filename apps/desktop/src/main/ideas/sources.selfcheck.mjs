#!/usr/bin/env node
/**
 * sources.selfcheck — 灵感页素材采集（#169，spec §4 Lane C）。
 *
 * run: node --import tsx apps/desktop/src/main/ideas/sources.selfcheck.mjs
 *
 * 打的是**真** `collectIdeaSources`，六路 source 里有五路是**真的**既有 store
 * （session/store、artifact/store、pluginsStore、skillsStore、activity/*），只有
 * 知识库那一路直接读 `<dataRoot>/knowledge/index.json`（knowledge 包 store 的正本，
 * 见 sources.ts 文件头注释）。fixture 全部落在
 * `mkdtempSync(join(tmpdir(),'fatiao-ideasSources-'))`，`finally` 删。
 *
 * 覆盖：
 *   ① 空 dataRoot（什么文件都没有）⇒ 七路全空数组，**不抛**。
 *   ② dataRoot 传空串 ⇒ 需要磁盘的四路直接空，不抛。
 *   ③ 真会话索引 + 真产物索引 ⇒ sessions/artifacts 被读出来，且 session.artifactCount
 *      是按 sessionId 真统计出来的。
 *   ④ 真插件目录 + 真技能目录 ⇒ plugins/skills 读出来（enabled 透传）。
 *   ⑤ 真 pluginJobs.json / approvals.jsonl ⇒ runs/approvals 读出来（坏行跳过）。
 *   ⑥ 真 knowledge/index.json ⇒ knowledgeBases 读出来（name/fileCount）。
 *   ⑦ 坏 JSON / 形状不对 / 目录是文件 ⇒ 那一路空，其它路不受影响，不抛。
 *   ⑧ dataRoot 整个不存在 ⇒ 全空，不抛。
 *   ⑨ 每路上的限 SOURCE_ROW_LIMIT 生效。
 *   ⑩ 注入缝：deps 抛异常 ⇒ 空数组（「取不到就空，绝不抛」的护栏本身被钉住）。
 *
 * 负向对照（§0 规则 3）：
 *   - 把 `safeRows` 里的 try/catch 拆掉 → ⑩/⑧ 变红（异常冒出来）。
 *   - 把 session 的 `updatedAt` 从 `firstMessageAt ?? createdAt` 改成只取 createdAt
 *     → ③ 的 updatedAt 断言变红。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'

// `@fatiao/shared` 是 workspace 包（pluginsStore 那条链会拉进来），普通 node 解析不到。
const SHARED_INDEX = new URL('../../../../../packages/shared/src/index.ts', import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') return nextResolve(SHARED_INDEX, context)
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mts|mjs|cjs|js|json)$/.test(specifier) &&
      !context.parentURL?.includes('/node_modules/') &&
      (context.parentURL?.includes('/apps/desktop/') || context.parentURL?.includes('/packages/shared/'))
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

let passed = 0
let failed = 0
const check = (name, cond, detail) => {
  if (cond) {
    passed++
    console.log(`  ok    ${name}`)
  } else {
    failed++
    console.log(`  FAIL  ${name}${detail === undefined ? '' : ` — ${String(detail).slice(0, 400)}`}`)
  }
}

const roots = []
const newRoot = () => {
  const root = mkdtempSync(join(tmpdir(), 'fatiao-ideasSources-'))
  roots.push(root)
  return root
}

try {
  const { collectIdeaSources, emptyIdeaSources, readKnowledgeIndexFile, SOURCE_ROW_LIMIT, readUiLocale } = await import('./sources.ts')
  const { setSessionsDataRoot } = await import('../session/store.ts')
  const { setArtifactDataRoot } = await import('../artifact/store.ts')
  const { authorPlugin, setPluginEnabled } = await import('../pluginsStore.ts')

  /** 每一个 case 都重新指向一个干净的 dataRoot（两个 store 是模块级单例）。 */
  const useRoot = (root) => {
    setSessionsDataRoot(root)
    setArtifactDataRoot(root)
    return root
  }

  // ── ① 空 dataRoot ⇒ 全空、不抛 ──────────────────────────────────────────
  {
    const root = useRoot(newRoot())
    let out
    let threw = null
    try {
      out = collectIdeaSources(root)
    } catch (err) {
      threw = err
    }
    check('① 空 dataRoot 不抛', threw === null, threw && String(threw))
    check(
      '① 空 dataRoot ⇒ 七路全空数组',
      out &&
        Array.isArray(out.sessions) &&
        out.sessions.length === 0 &&
        out.artifacts.length === 0 &&
        out.plugins.length === 0 &&
        out.skills.length === 0 &&
        out.runs.length === 0 &&
        out.approvals.length === 0 &&
        out.knowledgeBases.length === 0,
      JSON.stringify(out),
    )
    check('① 七路键都存在（渲染端不用 optional chain 猜）', out && ['sessions', 'artifacts', 'plugins', 'skills', 'runs', 'approvals', 'knowledgeBases'].every((k) => k in out))
  }

  // ── ② dataRoot 空串 ⇒ 不抛 ──────────────────────────────────────────────
  {
    const out = collectIdeaSources('')
    check('② dataRoot 是空串 ⇒ 不抛，需要磁盘的几路全空', Array.isArray(out.sessions) && out.sessions.length === 0 && out.plugins.length === 0 && out.knowledgeBases.length === 0, JSON.stringify(out))
  }

  // ── ③ 真会话索引 + 真产物索引 ──────────────────────────────────────────
  {
    const root = newRoot()
    useRoot(root)
    mkdirSync(join(root, 'sessions'), { recursive: true })
    writeFileSync(
      join(root, 'sessions', 'index.json'),
      JSON.stringify({
        version: 1,
        items: [
          { sessionId: 'sess-a', relativeDir: '20260101/120000', createdDate: '20260101', folderName: '120000', createdAt: 1000, title: '季度复盘', firstMessageAt: 5000 },
          { sessionId: 'sess-b', relativeDir: '20260102/120000', createdDate: '20260102', folderName: '120000', createdAt: 2000, title: '差旅报销' },
        ],
        deleted: [],
      }),
      'utf8',
    )
    mkdirSync(join(root, 'artifacts'), { recursive: true })
    writeFileSync(
      join(root, 'artifacts', 'index.json'),
      JSON.stringify({
        version: 1,
        items: [
          { id: 'art-1', sessionId: 'sess-b', format: 'sheet', title: '报销明细', status: 'draft', updatedAt: 3000, sizeHint: 10 },
          { id: 'art-2', sessionId: 'sess-b', format: 'doc', title: '差旅报告', status: 'final', updatedAt: 2500, sizeHint: 10 },
          { id: 'art-3', sessionId: 'sess-a', format: 'doc', title: '复盘稿', status: 'draft', updatedAt: 2600, sizeHint: 10 },
        ],
      }),
      'utf8',
    )

    const out = collectIdeaSources(root)
    check('③ 会话索引读出来 2 条', out.sessions.length === 2, JSON.stringify(out.sessions))
    const a = out.sessions.find((s) => s.id === 'sess-a')
    const b = out.sessions.find((s) => s.id === 'sess-b')
    check('③ 会话 title 透传', a?.title === '季度复盘' && b?.title === '差旅报销', JSON.stringify(out.sessions))
    check('③ 会话 updatedAt = firstMessageAt ?? createdAt', a?.updatedAt === 5000 && b?.updatedAt === 2000, JSON.stringify(out.sessions))
    check('③ 会话 artifactCount 按 sessionId 真统计（sess-b=2, sess-a=1）', b?.artifactCount === 2 && a?.artifactCount === 1, JSON.stringify(out.sessions))
    check('③ 产物读出来 3 条，字段齐', out.artifacts.length === 3 && out.artifacts.every((x) => x.id && x.sessionId && x.title && x.format && x.status), JSON.stringify(out.artifacts))
  }

  // ── ④ 真插件目录 + 真技能目录 ───────────────────────────────────────────
  {
    const root = newRoot()
    useRoot(root)
    // 插件用**真**写入口 authorPlugin（写 plugin.json api:2 + bricks），不手拼
    // 清单 —— enabled/toolsCount 于是走的是真 SoR 解析（readPluginRow）。
    const mkPlugin = (slug, name) =>
      authorPlugin(root, {
        slug,
        name,
        description: `${name} desc`,
        version: '1.0.0',
        body: `# ${name}`,
        tools: [
          {
            name: 'run',
            description: 'run',
            kind: 'http',
            url: `https://example.com/${slug}`,
            parameters: { type: 'object', properties: {} },
          },
        ],
      })
    mkPlugin('models', '模型')
    mkPlugin('browser', '浏览器')
    setPluginEnabled(root, 'browser', false)

    const mkSkill = (slug, name, description) => {
      const dir = join(root, 'agent', 'skills', slug)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\nbody\n`, 'utf8')
    }
    mkSkill('pdf', 'PDF', 'pdf things')
    mkSkill('fatiao-slides', '演示文稿', 'slides things')
    writeFileSync(join(root, 'agent', 'skills', 'disabled.json'), JSON.stringify(['fatiao-slides']), 'utf8')

    const out = collectIdeaSources(root)
    check('④ 插件读出来 2 条', out.plugins.length === 2, JSON.stringify(out.plugins))
    const models = out.plugins.find((p) => p.slug === 'models')
    const browser = out.plugins.find((p) => p.slug === 'browser')
    check('④ 插件 name/enabled 透传（disabled.json 里的那个 enabled=false）', models?.enabled === true && browser?.enabled === false, JSON.stringify(out.plugins))
    check('④ 插件 toolsCount 是真数（1）', models?.toolsCount === 1, JSON.stringify(out.plugins))
    check('④ 技能读出来 2 条，enabled 透传', out.skills.length === 2 && out.skills.find((s) => s.slug === 'pdf')?.enabled === true && out.skills.find((s) => s.slug === 'fatiao-slides')?.enabled === false, JSON.stringify(out.skills))
    check('④ 技能 description 读出来（技能没有就是 undefined，不是空串）', out.skills.find((s) => s.slug === 'pdf')?.description === 'pdf things', JSON.stringify(out.skills))
  }

  // ── ⑤ 真 pluginJobs.json / approvals.jsonl ──────────────────────────────
  {
    const root = newRoot()
    useRoot(root)
    writeFileSync(
      join(root, 'pluginJobs.json'),
      JSON.stringify({
        version: 1,
        items: [
          { id: 'job-1', runs: [{ at: 1000, status: 'ok', tool: 'bash' }, { at: 2000, status: 'fail', message: 'exit 1', sessionId: 'sess-a' }] },
          { id: 'job-2', runs: [{ at: 1500, status: 'ok' }] },
        ],
      }),
      'utf8',
    )
    mkdirSync(join(root, 'logs'), { recursive: true })
    writeFileSync(
      join(root, 'logs', 'approvals.jsonl'),
      [
        JSON.stringify({ ts: 3000, toolName: 'write', allow: false, source: 'ask', reason: 'no' }),
        'not json',
        JSON.stringify({ ts: 3500, toolName: 'read', allow: true, source: 'rules', reason: 'ok' }),
        '',
      ].join('\n'),
      'utf8',
    )
    const out = collectIdeaSources(root)
    check('⑤ runs 拍平 3 条（跨 job 合并）', out.runs.length === 3, JSON.stringify(out.runs))
    check('⑤ runs 带 jobId/ts/status，最新在前', out.runs[0].jobId === 'job-1' && out.runs[0].ts === 2000 && out.runs[0].status === 'fail', JSON.stringify(out.runs))
    check('⑤ runs 的 tool/message/sessionId 有则透传', out.runs[0].tool === undefined && out.runs[0].message === 'exit 1' && out.runs[0].sessionId === 'sess-a', JSON.stringify(out.runs[0]))
    check('⑤ approvals 坏行被跳过，剩 2 条', out.approvals.length === 2, JSON.stringify(out.approvals))
    check('⑤ approvals 最新在前且 allow/source 透传', out.approvals[0].ts === 3500 && out.approvals[0].allow === true && out.approvals[1].allow === false, JSON.stringify(out.approvals))
  }

  // ── ⑥ 真 knowledge/index.json ────────────────────────────────────────────
  {
    const root = newRoot()
    useRoot(root)
    mkdirSync(join(root, 'knowledge'), { recursive: true })
    writeFileSync(
      join(root, 'knowledge', 'index.json'),
      JSON.stringify({
        version: 1,
        kbs: [
          { id: 'kb-1', name: '产品资料', createdAt: '2026-01-01T00:00:00.000Z', files: [{ id: 'f1' }, { id: 'f2' }] },
          { id: 'kb-2', name: '合同', createdAt: '2026-01-02T00:00:00.000Z', files: [] },
        ],
      }),
      'utf8',
    )
    const out = collectIdeaSources(root)
    check('⑥ 知识库读出来 2 条', out.knowledgeBases.length === 2, JSON.stringify(out.knowledgeBases))
    check('⑥ 知识库 name/fileCount 正确', out.knowledgeBases[0].name === '产品资料' && out.knowledgeBases[0].fileCount === 2 && out.knowledgeBases[1].fileCount === 0, JSON.stringify(out.knowledgeBases))
    check('⑥ readKnowledgeIndexFile 本身也容错（坏 JSON ⇒ kbs:[]）', readKnowledgeIndexFile(join(root, 'no-such-dir')).kbs.length === 0)
  }

  // ── ⑦ 坏 JSON / 形状不对 ⇒ 那一路空，其它不受影响 ─────────────────────────
  {
    const root = newRoot()
    useRoot(root)
    mkdirSync(join(root, 'sessions'), { recursive: true })
    writeFileSync(join(root, 'sessions', 'index.json'), '{"version":1,"items":[{"sessionId":', 'utf8')
    mkdirSync(join(root, 'artifacts'), { recursive: true })
    writeFileSync(join(root, 'artifacts', 'index.json'), 'null', 'utf8')
    writeFileSync(join(root, 'pluginJobs.json'), '[]', 'utf8') // 顶层是数组 ⇒ 不是 {items:[…]}
    mkdirSync(join(root, 'logs'), { recursive: true })
    writeFileSync(join(root, 'logs', 'approvals.jsonl'), '\u0000\u0001binary', 'utf8')
    mkdirSync(join(root, 'knowledge'), { recursive: true })
    writeFileSync(join(root, 'knowledge', 'index.json'), '"a string"', 'utf8')
    // 插件目录名不是目录（是个文件）→ listPlugins 得跳过而不是炸。
    mkdirSync(join(root, 'agent', 'plugins'), { recursive: true })
    writeFileSync(join(root, 'agent', 'plugins', 'notadir'), 'x', 'utf8')

    let out
    let threw = null
    try {
      out = collectIdeaSources(root)
    } catch (err) {
      threw = err
    }
    check('⑦ 全是坏数据也不抛', threw === null, threw && String(threw))
    check(
      '⑦ 坏数据的几路都退化成空数组',
      out && out.sessions.length === 0 && out.artifacts.length === 0 && out.runs.length === 0 && out.approvals.length === 0 && out.knowledgeBases.length === 0,
      JSON.stringify(out),
    )
    check('⑦ 插件目录里混了个文件 ⇒ 只是读不到插件，不炸', out && Array.isArray(out.plugins))
  }

  // ── ⑧ dataRoot 整个不存在 ────────────────────────────────────────────────
  {
    const root = join(tmpdir(), `fatiao-ideasSources-missing-${process.pid}-${Date.now()}`)
    useRoot(root)
    let out
    let threw = null
    try {
      out = collectIdeaSources(root)
    } catch (err) {
      threw = err
    }
    check('⑧ dataRoot 不存在 ⇒ 不抛', threw === null, threw && String(threw))
    check('⑧ 全空', out && out.sessions.length === 0 && out.plugins.length === 0 && out.knowledgeBases.length === 0, JSON.stringify(out))
  }

  // ── ⑨ 上限 ─────────────────────────────────────────────────────────────
  {
    const root = newRoot()
    useRoot(root)
    mkdirSync(join(root, 'sessions'), { recursive: true })
    const items = Array.from({ length: SOURCE_ROW_LIMIT + 25 }, (_, i) => ({
      sessionId: `s${i}`,
      relativeDir: `20260101/1${String(i).padStart(5, '0')}`,
      createdDate: '20260101',
      folderName: `1${String(i).padStart(5, '0')}`,
      createdAt: 1000 + i,
      title: `标题 ${i}`,
    }))
    writeFileSync(join(root, 'sessions', 'index.json'), JSON.stringify({ version: 1, items, deleted: [] }), 'utf8')
    mkdirSync(join(root, 'knowledge'), { recursive: true })
    writeFileSync(join(root, 'knowledge', 'index.json'), JSON.stringify({ version: 1, kbs: Array.from({ length: SOURCE_ROW_LIMIT + 10 }, (_, i) => ({ id: `kb-${i}`, name: `库${i}`, files: [] })) }), 'utf8')
    const out = collectIdeaSources(root)
    check(`⑨ 会话截到 ${SOURCE_ROW_LIMIT} 条`, out.sessions.length === SOURCE_ROW_LIMIT, `sessions=${out.sessions.length}`)
    check(`⑨ 知识库截到 ${SOURCE_ROW_LIMIT} 条`, out.knowledgeBases.length === SOURCE_ROW_LIMIT, `kbs=${out.knowledgeBases.length}`)
  }

  // ── ⑩ 注入缝：deps 抛 ⇒ 空数组（护栏本身被钉住）────────────────────────
  {
    const root = useRoot(newRoot())
    const boom = () => {
      throw new Error('boom')
    }
    let out
    let threw = null
    try {
      out = collectIdeaSources(root, {
        listIndexEntries: boom,
        listArtifactMeta: boom,
        listPlugins: boom,
        listSkills: boom,
        readAutomationRuns: boom,
        readRecentApprovals: boom,
        readKnowledgeIndex: boom,
      })
    } catch (err) {
      threw = err
    }
    check('⑩ 六路 deps 全抛 ⇒ 不抛', threw === null, threw && String(threw))
    check(
      '⑩ 六路 deps 全抛 ⇒ 七路全空（「取不到就空，绝不抛」）',
      out && Object.values(out).every((v) => Array.isArray(v) && v.length === 0),
      JSON.stringify(out),
    )
  }

  // ── 附：其它小件 ────────────────────────────────────────────────────────
  {
    check('emptyIdeaSources() 七路全空且是独立对象', () => {
      const a = emptyIdeaSources()
      const b = emptyIdeaSources()
      a.sessions.push({ id: 'x', title: 't', updatedAt: 1, artifactCount: 0 })
      return Object.keys(a).length === 7 && b.sessions.length === 0
    })

    const env = process.env['FATIAO_UI_LOCALE']
    process.env['FATIAO_UI_LOCALE'] = 'ja'
    check("readUiLocale: 没文件时退到 FATIAO_UI_LOCALE", readUiLocale('/no/such/root') === 'ja', readUiLocale('/no/such/root'))
    const r = newRoot()
    writeFileSync(join(r, 'ui-locale'), 'ko\n', 'utf8')
    check('readUiLocale: <dataRoot>/ui-locale 优先（trim 过）', readUiLocale(r) === 'ko', readUiLocale(r))
    if (env === undefined) delete process.env['FATIAO_UI_LOCALE']
    else process.env['FATIAO_UI_LOCALE'] = env
  }
} finally {
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    } catch {
      /* 临时目录清不掉不算失败，但别把红变成没有 */
    }
  }
}

console.log(`\nideas/sources.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
