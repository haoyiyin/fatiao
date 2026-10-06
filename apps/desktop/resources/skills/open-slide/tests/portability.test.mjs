#!/usr/bin/env node
/**
 * portability.test.mjs — open-slide 技能的可移植性门（纯 Node，零第三方依赖）。
 *
 * 断言：
 *   1) 对**真实技能树**跑 scripts/portability-audit.mjs → exit 0。
 *   2) 负向对照：往 mkdtempSync 临时副本里塞一个宿主 deck 工具 token → audit exit 1；
 *      删掉它 → audit exit 0（证明守门器真的在拦，而不是恒绿）。
 *   3) SKILL.md 的 description 非空、单行（YAML 解析后仍是 string）、不含内嵌双引号。
 *      优先复用与 src/main/skillFrontmatter.selfcheck.mjs 同款的严格 `yaml`；拿不到就退回正则。
 *   4) 技能树内**不存在** `tools.json`（D4 的机械保证）。
 *   5) 技能树内**不存在** node_modules / *.tgz / vendored open-slide 副本（PLAN §8 C5）。
 *
 * 打印 PASS/FAIL，任一失败 exit 1。
 *
 * 注意：本文件在技能树内，自己也会被 portability-audit.mjs 扫描。故所有被禁 token
 * 都不以字面量形式出现——宿主 deck 工具 token 由字符片段拼装（见 HOST_DECK_TOKEN）。
 */

import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync, existsSync, mkdtempSync, rmSync, cpSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..') // 技能根 open-slide/
const AUDIT = join(ROOT, 'scripts', 'portability-audit.mjs')
const SKILL_MD = join(ROOT, 'SKILL.md')

// 宿主 deck 工具名（拼装，避免本文件自身被守门器命中）:`deck` + `.` + `status`
const HOST_DECK_TOKEN = ['deck', '.', 'status'].join('')

let n = 0
let failed = 0
const ok = (cond, label) => {
  n++
  const mark = cond ? 'PASS' : 'FAIL'
  if (!cond) failed++
  console.log(`${mark} ${label}`)
}

/** 跑 audit，返回 {status, out}。 */
function runAudit(root) {
  const r = spawnSync(process.execPath, [AUDIT, '--root', root], { encoding: 'utf8' })
  const out = (r.stdout || '') + (r.stderr || '')
  const status = r.error && r.error.code === 'ENOENT' ? 127 : r.status ?? 1
  return { status, out }
}

/** 递归列出 root 下全部文件（绝对路径）；不跳过任何目录（node_modules 要能检出）。 */
function walkFiles(root) {
  const out = []
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      const abs = join(dir, e.name)
      if (e.isDirectory()) stack.push(abs)
      else if (e.isFile()) out.push(abs)
    }
  }
  out.sort()
  return out
}

// ── 1) 真实技能树必须干净 ─────────────────────────────────────────────────────
{
  const { status, out } = runAudit(ROOT)
  console.log(`--- audit(real tree) exit=${status} ---`)
  console.log(out.trimEnd())
  ok(status === 0, 'audit on the real skill tree exits 0 (clean)')
}

// ── 2) 负向对照：塞 token 必须变红，删掉必须变绿 ────────────────────────────────
{
  const tmp = mkdtempSync(join(tmpdir(), 'open-slide-portability-'))
  try {
    const copy = join(tmp, 'open-slide')
    cpSync(ROOT, copy, { recursive: true })
    const planted = join(copy, 'references', 'zz-neg-control.md')
    writeFileSync(planted, `# negative control\n\ndeck tool call: ${HOST_DECK_TOKEN}\n`, 'utf8')

    const dirty = runAudit(copy)
    console.log(`--- audit(temp copy + planted token) exit=${dirty.status} ---`)
    console.log(dirty.out.trimEnd())
    ok(dirty.status === 1, 'audit exits 1 after planting a host deck-tool token')
    ok(dirty.out.includes(HOST_DECK_TOKEN) || dirty.out.includes('host-deck-tool'),
      'audit output names the planted host deck-tool token')

    rmSync(planted)
    const clean = runAudit(copy)
    console.log(`--- audit(temp copy, token removed) exit=${clean.status} ---`)
    console.log(clean.out.trimEnd())
    ok(clean.status === 0, 'audit exits 0 again after removing the token (idempotent restore)')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

// ── 3) SKILL.md frontmatter / description ────────────────────────────────────
{
  const raw = existsSync(SKILL_MD) ? readFileSync(SKILL_MD, 'utf8').replace(/^\uFEFF/, '') : ''
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)
  ok(!!m, 'SKILL.md has a frontmatter block')

  if (m) {
    const fmText = m[1]

    // 同款严格 YAML（有则用），否则退回正则。
    let fm = null
    let usedYaml = false
    try {
      const require = createRequire(import.meta.url)
      const YAML = require('yaml')
      fm = YAML.parse(fmText)
      usedYaml = true
    } catch (e) {
      console.log(`NOTE strict yaml unavailable/failed (${e.code || e.message}); falling back to regex`)
    }

    // description 必须单行出现（源文本层面）
    const lineMatch = /^description:[ \t]*(.*)$/m.exec(fmText)
    ok(!!lineMatch, 'SKILL.md description appears on a single source line')
    const rawValue = lineMatch ? lineMatch[1] : ''
    ok(rawValue.trim().length > 0, 'SKILL.md description line is non-empty')
    ok(!rawValue.includes('"'), 'SKILL.md description has no embedded double quote')
    ok(/^description:[ \t]*\S/.test(lineMatch ? lineMatch[0] : ''), 'description value starts on the same line as the key')

    if (usedYaml) {
      ok(!!fm && typeof fm === 'object', 'frontmatter parses as a YAML mapping')
      ok(typeof fm?.name === 'string' && fm.name === 'open-slide',
        `frontmatter name === "open-slide" (got ${JSON.stringify(fm?.name)})`)
      ok(typeof fm?.description === 'string' && fm.description.trim().length > 0,
        'parsed description is a non-empty string')
      ok(typeof fm?.description === 'string' && !fm.description.includes('\n'),
        'parsed description is a single line')
      ok(typeof fm?.description === 'string' && !fm.description.includes('"'),
        'parsed description contains no double quote')
    } else {
      // 退回正则：从 map 里取 description 值（本技能 description 是 plain scalar）。
      const value = rawValue.trim()
      ok(value.length > 0 && !value.includes('\n'), 'regex: description is a non-empty single line')
      ok(!value.includes('"'), 'regex: description contains no double quote')
    }
  }
}

// ── 4) 不得有 tools.json ──────────────────────────────────────────────────────
{
  const hits = walkFiles(ROOT).filter((p) => p.split(sep).pop() === 'tools.json')
  ok(hits.length === 0, `no tools.json anywhere in the skill tree (found ${hits.length})`)
}

// ── 5) 不得有 node_modules / *.tgz / vendored open-slide 副本 ─────────────────
{
  const files = walkFiles(ROOT)
  const nodeModules = files.filter((p) => p.split(sep).includes('node_modules'))
  ok(nodeModules.length === 0, `no node_modules in the skill tree (found ${nodeModules.length})`)

  const tgz = files.filter((p) => p.toLowerCase().endsWith('.tgz'))
  ok(tgz.length === 0, `no *.tgz tarballs in the skill tree (found ${tgz.length})`)

  // vendored open-slide 副本：任何 package.json 声明 name === "@open-slide/core"（被打包进来）。
  const vendored = files.filter((p) => {
    if (p.split(sep).pop() !== 'package.json') return false
    try {
      const j = JSON.parse(readFileSync(p, 'utf8'))
      return typeof j?.name === 'string' && j.name === '@open-slide/core'
    } catch {
      return false
    }
  })
  ok(vendored.length === 0, `no vendored @open-slide/core package.json (found ${vendored.length})`)
}

console.log(`portability.test: ${n - failed}/${n} passed`)
process.exit(failed ? 1 : 0)
