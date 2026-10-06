#!/usr/bin/env node
/**
 * portability-audit.mjs — 技能树可移植性守门器（纯 Node，零第三方依赖）。
 *
 * 用途：扫描技能树内所有文本文件，找出「宿主耦合」痕迹，保证 `open-slide`
 * 技能换到任何通用 coding agent（Claude Code / Codex / 裸 pi）都能照做：
 * 不允许出现宿主品牌名、宿主 deck 工具名、宿主环境变量、宿主 artifact /
 * plugin 内部 id、构建机绝对路径、宿主数据根布局。
 *
 * 只用 `node:fs` / `node:path` / `node:url`。不联网、不写盘、不改环境、不起子进程。
 *
 * ── 规格偏离说明（有意为之，见 PLAN §6 L0 与本泳道报告「偏离」段）──────────
 * PLAN §6 L0 原文的 forbidden token 表里写的是「反斜杠 b + deck + 点」这条
 * 模式（匹配任意 `deck.`）。字面实现会假红：英文散文里句末句号紧跟单词
 * deck 很常见（上游 transitions.md 有 "one deck. Restraint is the rhythm."），
 * 会整段误判。宿主的 deck 工具名一定是 `deck` + 点 + 标识符 形式，故本实现
 * 收紧为 `\bdeck\.[A-Za-z_]`。负向对照（塞一个真实 deck 工具名必须判红）
 * 仍然成立，不放宽任何真实耦合点的检出能力。
 *   · `deck` + `.` + 空格/大写句首 → 不匹配（散文）
 *   · `deck` + `.` + 小写字母或下划线 → 匹配（工具名）
 *
 * ── 本脚本自身的可移植性 ───────────────────────────────────────────────────
 * 本脚本会扫描自己（它在技能树内）。故所有被禁 token 的模式都不以字面量
 * 形式出现：品牌名模式由字符片段拼装（见 BRAND_TOKEN），命中标签（token id）
 * 也刻意不含被禁词，注释里只写「宿主品牌名」而不写具体品牌字面量。
 *
 * ── 第二处规格偏离（顺带修正）─────────────────────────────────────────────
 * PLAN 原文的 Windows 盘符模式是裸 `[A-Za-z]:\`。它与 POSIX 那条不同、
 * 没有前置非标识符守卫，会误伤正常代码里的正则转义（任何 `\d`/`\w` 前面
 * 恰好是一个字母加冒号时，如 `localhost:\d+` 会假红）。故本实现给 Windows
 * 那条补上
 * 与 POSIX 同款的守卫 `(?:^|[^A-Za-z0-9_])`，只认「非标识符 + 盘符加冒号加
 * 反斜杠」（如路径串开头的盘符形式），不误伤源码里正常的正则转义。
 *
 * 用法：
 *   node portability-audit.mjs [--root <dir>] [--json] [--help]
 * 默认根 = 本脚本所在目录的上一级（即技能根 open-slide/）。
 * 退出码：0 干净 / 1 有命中 / 2 参数或根目录错误。
 *
 * 输出：
 *   命中 → 每行 `file:line:token`（相对技能根、POSIX 分隔符），末行中文摘要。
 *   干净 → `portability-audit: clean (N files scanned)`
 *   无文件 → `portability-audit: no files scanned`（exit 0，空技能树是合法状态）
 *   `--json` → `{root, files, findings:[{file,line,token}], clean}`
 */

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { dirname, resolve, relative, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

// ────────────────────────────────────────────────────────────────────────────
// 唯一白名单常量块。禁止在别处散落任何放行逻辑。
// ────────────────────────────────────────────────────────────────────────────
const WHITELIST = {
  /**
   * 「同类技能边界指路」——技能正文里唯一允许出现宿主品牌的地方，是指向
   * 同族的两个以宿主品牌为前缀的技能（在不装宿主品牌套件的机器上它们不存在，
   * 仅作提示）。判据：命中的字符区间完全落在某次边界技能名出现区间内 → 放行。
   * 这是本脚本里唯一以字面量出现被禁词的地方，且由该规则自身豁免。
   */
  boundarySkillNames: ['fatiao-docs', 'fatiao-sheets'],

  /** 行内注记：出现在该行任意位置即整行放行（README 讲可移植性时用）。 */
  inlineMarker: '<!-- portable-allow -->',

  /** 文件名含这些子串 → 整个文件放行（第三方许可文本必须写第三方名）。 */
  fileNamePatterns: ['LICENSE', 'THIRD-PARTY'],
}

/**
 * forbidden token 表。每项 = {id, re}；re 是工厂函数，每次返回全新带 g 的
 * 正则（避免 lastIndex 串味）。id 是输出给用户看的命中标签。
 */
const BRAND_TOKEN = ['fat', 'iao'].join('') // 拼装，避免守门器命中自身
const FORBIDDEN_TOKENS = [
  { id: 'brand', re: () => new RegExp(`\\b${BRAND_TOKEN}\\b`, 'gi') },
  { id: 'host-deck-tool', re: () => /\bdeck\.[A-Za-z_]/g },
  { id: 'host-env', re: () => /FATIAO_[A-Z_]+/g },
  { id: 'host-artifact', re: () => /artifact\.(?:import|create)/g },
  { id: 'host-plugin-id', re: () => /plugin_[A-Za-z_]+/g },
  { id: 'abs-path-posix', re: () => /(?:^|[^A-Za-z0-9_])\/home\//g },
  { id: 'abs-path-windows', re: () => /(?:^|[^A-Za-z0-9_])[A-Za-z]:\\/g },
  { id: 'host-skills-layout', re: () => /agent\/skills\//g },
]

const SKIP_DIRS = new Set(['node_modules', '.git'])

// ── 参数解析 ────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const selfDir = dirname(fileURLToPath(import.meta.url))
  const opts = { root: resolve(selfDir, '..'), json: false, help: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') opts.json = true
    else if (a === '--help' || a === '-h') opts.help = true
    else if (a === '--root') {
      const v = argv[++i]
      if (!v) throw new Error('--root 需要一个目录参数')
      opts.root = resolve(v)
    } else if (a.startsWith('--root=')) {
      opts.root = resolve(a.slice('--root='.length))
    } else {
      throw new Error(`未知参数：${a}`)
    }
  }
  return opts
}

// ── 文件遍历 ────────────────────────────────────────────────────────────────
function walk(root) {
  const out = []
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue // 读不了就当没有（fail-closed 不崩）
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue
        stack.push(join(dir, e.name))
      } else if (e.isFile()) {
        out.push(join(dir, e.name))
      }
    }
  }
  out.sort()
  return out
}

/** 二进制判定：含 NUL 字节，或无法严格 utf8 解码。返回 string | null。 */
function readUtf8Text(path) {
  let buf
  try {
    buf = readFileSync(path)
  } catch {
    return null
  }
  if (buf.includes(0)) return null
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    return null
  }
}

function fileIsWhitelisted(relPath) {
  const base = relPath.split('/').pop() ?? relPath
  return WHITELIST.fileNamePatterns.some((p) => base.includes(p))
}

/** 命中区间是否落在边界技能名（白名单）的出现区间内。 */
function insideBoundarySkill(line, start, end) {
  const lower = line.toLowerCase()
  for (const name of WHITELIST.boundarySkillNames) {
    let idx = lower.indexOf(name)
    while (idx !== -1) {
      if (start >= idx && end <= idx + name.length) return true
      idx = lower.indexOf(name, idx + 1)
    }
  }
  return false
}

/** 收集一行里的 forbidden token 命中（已过滤白名单）。 */
function collectFindings(line) {
  const hits = []
  for (const spec of FORBIDDEN_TOKENS) {
    const re = spec.re()
    let m
    while ((m = re.exec(line)) !== null) {
      const start = m.index
      const end = m.index + m[0].length
      if (insideBoundarySkill(line, start, end)) continue
      hits.push(spec.id)
      if (m.index === re.lastIndex) re.lastIndex++ // 防零宽死循环
    }
  }
  return hits
}

// ── 主流程 ──────────────────────────────────────────────────────────────────
function audit(root) {
  const result = { root, files: 0, findings: [], clean: true }
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    return { ...result, rootMissing: true }
  }
  const files = walk(root)
  const findings = []
  for (const abs of files) {
    const rel = relative(root, abs).split(sep).join('/')
    if (fileIsWhitelisted(rel)) continue
    const text = readUtf8Text(abs)
    if (text === null) continue // 二进制 / 不可读 → 跳过
    result.files++
    const lines = text.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (line.includes(WHITELIST.inlineMarker)) continue
      for (const token of collectFindings(line)) {
        findings.push({ file: rel, line: i + 1, token })
      }
    }
  }
  // 去重（同一 file:line:token 只报一次），顺序稳定。
  const seen = new Set()
  result.findings = findings.filter((f) => {
    const k = `${f.file}:${f.line}:${f.token}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
  result.clean = result.findings.length === 0
  return result
}

function main() {
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (e) {
    console.error(`portability-audit: ${e.message}`)
    process.exit(2)
  }
  if (opts.help) {
    console.log(
      [
        'portability-audit.mjs — 技能树可移植性守门器',
        '用法: node portability-audit.mjs [--root <dir>] [--json]',
        '  默认根 = 技能根（本脚本所在目录的上一级）',
        '退出码: 0 干净 / 1 有命中 / 2 参数或根目录错误',
      ].join('\n')
    )
    process.exit(0)
  }

  const r = audit(opts.root)
  if (r.rootMissing) {
    console.error(`portability-audit: root not found: ${r.root}`)
    process.exit(2)
  }

  if (opts.json) {
    console.log(JSON.stringify({ root: r.root, files: r.files, findings: r.findings, clean: r.clean }, null, 2))
    process.exit(r.clean ? 0 : 1)
  }

  if (r.files === 0) {
    console.log('portability-audit: no files scanned')
    process.exit(0)
  }
  if (r.clean) {
    console.log(`portability-audit: clean (${r.files} files scanned)`)
    process.exit(0)
  }
  for (const f of r.findings) console.log(`${f.file}:${f.line}:${f.token}`)
  console.log(
    `portability-audit: ${r.findings.length} finding(s) in ${r.files} file(s) scanned —— 技能树不得出现宿主耦合 token（白名单见脚本 WHITELIST 常量）`
  )
  process.exit(1)
}

main()
