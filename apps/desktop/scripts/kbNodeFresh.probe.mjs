#!/usr/bin/env node
/**
 * kbNodeFresh.probe.mjs — 父 agent 的独立验收探针（不由 pi 维护）。
 *
 * 在临时 dataRoot 上，用仓库里的插件包 + vendor 载荷跑一次**零 Python、零联网**的端到端：
 * 静态纯度断言 → 建库 → 导入中文文本 → 用只出现在该文本里的短语检索命中。
 *
 *   node apps/desktop/scripts/kbNodeFresh.probe.mjs [--stage 1|2] [--keep] [--pack <dir>]
 *
 * 退出码 0 = 通过。该探针不依赖 pi 维护的任何文件。
 */
import { cpSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const packArg = process.argv.indexOf('--pack')
const PACK = packArg >= 0 ? process.argv[packArg + 1] : join(HERE, '..', 'resources', 'plugins', 'knowledge')
const KEEP = process.argv.includes('--keep')
const stageArg = process.argv.indexOf('--stage')
const STAGE = stageArg >= 0 ? process.argv[stageArg + 1] : '1'

const UNIQUE = '发条知识库纯 Node 探针独有句-梧桐雨巷'
const fails = []
const oks = []
const ok = (l) => { oks.push(l); console.log(`  pass: ${l}`) }
const bad = (l, why) => { fails.push(l + (why ? ` (${why})` : '')); console.error(`  FAIL: ${l}${why ? ' — ' + why : ''}`) }

// ── 网络守卫：任何非回环连接都记下来 ─────────────────────────────────────────
const netHits = []
{
  const req = createRequire(import.meta.url)
  for (const name of ['http', 'https']) {
    const mod = req(`node:${name}`)
    for (const fn of ['request', 'get']) {
      const orig = mod[fn]
      mod[fn] = function (input, ...rest) {
        const s = typeof input === 'string' ? input : (input?.href || input?.hostname || '')
        const bare = String(s).replace(/^https?:\/\//, '')
        if (bare && !/^(127\.0\.0\.1|localhost|\[::1\])/.test(bare)) netHits.push(`${name}.${fn} ${s}`)
        return orig.call(this, input, ...rest)
      }
    }
  }
}

function staticChecks() {
  if (!existsSync(PACK)) { bad('pack dir exists', PACK); return }
  ok('pack dir exists')
  for (const rel of ['kb-node/index.mjs', 'backend.js', 'plugin.json', 'options.json', 'tools.json']) {
    if (existsSync(join(PACK, rel))) ok(`pack has ${rel}`); else bad(`pack has ${rel}`)
  }
  for (const legacy of ['kb-service', 'wheels', 'runtime', 'models']) {
    if (existsSync(join(PACK, legacy))) bad(`legacy ${legacy}/ removed (Python era)`); else ok(`legacy ${legacy}/ removed`)
  }
  for (const rel of ['onnxruntime-node', 'onnxruntime-common', 'tokenizers']) {
    if (existsSync(join(PACK, 'vendor', rel))) ok(`vendor/${rel} present`); else bad(`vendor/${rel} present`)
  }
  const modelDir = STAGE === '2' ? 'qwen3-embedding-0.6b' : 'embeddinggemma-300m'
  if (existsSync(join(PACK, 'vendor', modelDir))) ok(`vendor/${modelDir} present`); else bad(`vendor/${modelDir} present`)

  const backend = readFileSync(join(PACK, 'backend.js'), 'utf8')
  const forbidden = [/python-build-standalone/i, /\bpython\b/i, /uvicorn/i, /\bvenv\b/i, /\bpip\b/i]
  const hits = forbidden.filter((re) => re.test(backend))
  if (hits.length) bad('backend.js free of python/venv/uvicorn literals', hits.map(String).join(','))
  else ok('backend.js free of python/venv/uvicorn literals')
  if (/\bspawn(?:Sync)?\s*\(/.test(backend)) bad('backend.js spawns no process'); else ok('backend.js spawns no process')

  // 包内定位：vendored 运行时必须真的从 <pack>/vendor 加载，且裸 require 不得从包里解析成功。
  // 注意：vendor/ 是扁平布局（不是 node_modules），所以只能走包自己的 loader vendor.cjs。
  try {
    const outer = createRequire(import.meta.url)
    const v = outer(join(PACK, 'kb-node', 'vendor.cjs'))
    const st = v.vendorStatus()
    if (st.onnxruntimeNode && st.tokenizers) ok('vendorStatus reports the staged payload')
    else bad('vendorStatus reports the staged payload', JSON.stringify(st))
    v.loadOrt()
    // require.cache 里落点的前缀证明它来自包内 vendor，而不是宿主 node_modules。
    const fromVendor = Object.keys(outer.cache ?? {}).filter((p) => p.startsWith(v.vendorDir))
    if (fromVendor.length > 0) ok(`onnxruntime-node loaded from <pack>/vendor (${fromVendor.length} module file(s))`)
    else bad('onnxruntime-node loaded from <pack>/vendor', 'no require.cache entry under vendorDir')
    try {
      createRequire(join(PACK, 'kb-node', 'x.cjs')).resolve('onnxruntime-node')
      bad('bare require("onnxruntime-node") does NOT resolve from the pack (host-leak guard)')
    } catch { ok('bare require("onnxruntime-node") does NOT resolve from the pack') }
  } catch (e) { bad('onnxruntime-node loads in-pack via vendor.cjs', String(e).slice(0, 120)) }

  // brief #6: the codec set is permissive-only, and the copyleft ones must stay absent.
  const VNM = join(PACK, 'vendor', 'node_modules')
  const CODECS = ['@audio/decode-wav', 'libflacjs', 'minimp3-wasm', 'stb-vorbis']
  const missing = CODECS.filter((c) => !existsSync(join(VNM, c)))
  if (missing.length) bad('permissive audio codec set is vendored', missing.join(', '))
  else ok(`permissive audio codec set is vendored (${CODECS.length} packages)`)

  const COPYLEFT = ['@audio/decode-aac', 'codec-parser', 'mpg123-decoder']
  const still = COPYLEFT.filter((c) => existsSync(join(VNM, c)))
  if (still.length) bad('copyleft decoders stay out of the payload', still.join(', '))
  else ok('copyleft decoders stay out of the payload (aac / codec-parser / mpg123)')

  try {
    const p = createRequire(join(PACK, 'vendor', 'noop.cjs')).resolve('stb-vorbis')
    if (p.startsWith(join(PACK, 'vendor'))) ok('stb-vorbis resolves in-pack')
    else bad('stb-vorbis resolves in-pack', p)
  } catch (e) { bad('stb-vorbis resolves in-pack', String(e).slice(0, 90)) }
}

async function e2e() {
  const root = mkdtempSync(join(tmpdir(), 'fatiao-kbnode-'))
  const dataRoot = join(root, 'data')
  mkdirSync(dataRoot, { recursive: true })
  const packCopy = join(root, 'plugins', 'knowledge')
  mkdirSync(dirname(packCopy), { recursive: true })
  const VENDOR = join(PACK, 'vendor')
  // 只拷代码；vendor（GB 级模型）软链挂回，避免复制。
  cpSync(PACK, packCopy, { recursive: true, filter: (src) => !src.startsWith(VENDOR) })
  if (existsSync(VENDOR)) symlinkSync(VENDOR, join(packCopy, 'vendor'), 'dir')
  ok('temp dataRoot + pack copy prepared')

  const mod = await import(pathToFileURL(join(packCopy, 'kb-node', 'index.mjs')).href)
  if (typeof mod.createKnowledge !== 'function') { bad('kb-node exports createKnowledge'); return }
  ok('kb-node exports createKnowledge')

  const kb = await mod.createKnowledge({ packDir: packCopy, dataRoot, stage: Number(STAGE) })
  const created = await kb.createKb({ name: 'probe-kb' })
  const kbId = created?.id ?? created?.kbId
  if (!kbId) { bad('createKb returned an id', JSON.stringify(created).slice(0, 120)); return }
  ok(`createKb -> ${kbId}`)

  const txt = join(root, 'zh.txt')
  writeFileSync(txt, `${UNIQUE}\n发条是一个桌面 AI agent，可以在任务对话里直接操作电脑。\n`, 'utf8')
  const added = await kb.addFiles({ kbId, paths: [txt] })
  const row0 = (added?.files ?? [])[0]
  if (row0?.status === 'error') { bad('addFiles succeeded', row0.error || row0.errorCode); return }
  ok(`addFiles accepted (${row0?.chunks ?? '?'} chunks)`)

  let status = row0?.status
  for (let i = 0; i < 180 && status !== 'done'; i++) {
    const rows = (await kb.listFiles({ kbId }))?.files ?? []
    status = rows.find((r) => r.name === 'zh.txt')?.status ?? status
    if (status === 'error') { bad('ingest finished', JSON.stringify(rows).slice(0, 160)); return }
    await new Promise((r) => setTimeout(r, 500))
  }
  if (status === 'done') ok('ingest finished (status=done)')
  else { bad('ingest finished within 90s', `last status=${status}`); return }

  const ans = await kb.ask({ query: '梧桐雨巷', kbIds: [kbId] })
  const items = ans?.items ?? []
  if (ans?.ok && items.length && String(items[0].chunk).includes('梧桐雨巷')) ok(`ask hit the unique sentence (score=${items[0].score})`)
  else bad('ask hit the unique sentence', JSON.stringify(ans).slice(0, 200))

  // 分数同量纲：单位向量下 Chroma 的 cosine 距离 = 1-cos ∈ [0,2]
  if (items.length && typeof items[0].score === 'number' && items[0].score >= 0 && items[0].score <= 2) {
    ok('score is in the Chroma cosine-distance range [0,2]')
  } else bad('score in the Chroma cosine-distance range [0,2]', String(items[0]?.score))

  await kb.dispose?.()
  if (KEEP) console.log(`  (kept ${root})`)
  else rmSync(root, { recursive: true, force: true })
}

try { staticChecks() } catch (e) { bad('static checks threw', String(e).split('\n')[0].slice(0, 160)) }
try { await e2e() } catch (e) { bad('e2e threw', String(e).split('\n')[0].slice(0, 200)) }

if (netHits.length) bad('no non-loopback network', netHits.slice(0, 3).join(' | '))
else ok('no non-loopback network')

console.log(`\n${oks.length} passed / ${fails.length} failed`)
for (const f of fails) console.error(' - ' + f)
process.exit(fails.length ? 1 : 0)
