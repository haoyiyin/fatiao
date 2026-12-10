#!/usr/bin/env node
// privacy-scan.mjs — P0-B6: 发布前的隐私/内部信息扫描。
//
// 为什么需要它：随包产物（`resources/**`：技能、插件、声音、工坊内容）会直接进入用户机器，
// 一旦把构建机的绝对路径、内部仓库名、维护者账号带进去，就再也收不回来了——而且这类东西
// 不会让任何测试变红。真实反例：`gen-model-catalog-patch.mjs` 曾把
// `/home/user/.hermes/cache/scratch/...` 硬编码成默认值。
//
// 用法：
//   node apps/desktop/scripts/privacy-scan.mjs                 # 扫随包目录（默认 resources/）
//   node apps/desktop/scripts/privacy-scan.mjs --dir <path>    # 额外/替换目标（可重复）
//   node apps/desktop/scripts/privacy-scan.mjs --json          # 机器可读
//   node apps/desktop/scripts/privacy-scan.mjs --quiet-clean   # 通过时不打印
// 命中 → 非 0 退出（**不许 SKIP 成绿**：扫不到目标目录也是非 0，见 assertTargetsExist）。
//
// 规则设计原则：**宁窄勿宽**。一个会误报的扫描器最后一定会被绕过或关掉，所以这里只拦
// 「确定是泄露」的形态，并把每条规则的取舍写在下面。
//
// 环境变量：
//   PRIVACY_BUILD_USER          覆盖「构建机用户名」（默认取 userInfo().username）
//   PRIVACY_SCAN_EMAILS=1       打开邮箱规则（默认关：实测在真实 resources/ 上误报 80+ 处——
//                               夹具邮箱、README 示例邮箱、模板占位邮箱；信噪比太差）
//   PRIVACY_MAINTAINER_EMAILS   a@x.com,b@y.com —— 只盯这些具体地址（配合上一条使用）
//
// 已知边界（照实写）：归属文件（LICENSE/NOTICE/README/CHANGELOG…）里的第三方账号与邮箱是
// 正当署名，规则对它们放宽；路径类规则在归属文件里**照样生效**。

import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir, userInfo } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const APP = resolve(HERE, '..')
const REPO = resolve(HERE, '..', '..', '..')

const argv = process.argv.slice(2)
const JSON_OUT = argv.includes('--json')
const QUIET_CLEAN = argv.includes('--quiet-clean')
const dirArgs = []
for (let i = 0; i < argv.length; i++) if (argv[i] === '--dir' && argv[i + 1]) dirArgs.push(resolve(argv[i + 1]))

/** 默认目标 = 随包目录。工坊暂存（homedir()/fatiao-ws-stage）存在时也算——它是发给 Steam 的内容。 */
const DEFAULT_TARGETS = [join(APP, 'resources')]
const WORKSHOP_STAGE = join(homedir(), 'fatiao-ws-stage')

const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', 'dist', 'dist-electron', 'out', '.probe-cache', 'pylibs', '.stage-tmp'])
/** 二进制/大文件直接跳过：命中率极低，而且读 2 MB 图片只是浪费。 */
const SKIP_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.icns', '.pdf', '.zip', '.gz', '.tgz', '.whl', '.so', '.dll', '.exe', '.node', '.dylib', '.bin', '.db', '.sqlite', '.woff', '.woff2', '.ttf', '.otf', '.mp3', '.mp4', '.wav', '.pyc', '.asar', '.7z', '.vdf'])
// .vdf = 工坊暂存目录里的 steamcmd 清单（`~/fatiao-ws-stage/<itemId>.vdf`）：它**不在**上传内容里
// （上传的是清单指向的 contentfolder），而且天生带构建机的绝对路径 —— 扫它只会把闸门吵红。
const MAX_BYTES = 2 * 1024 * 1024

/**
 * 归属文件（第三方许可/署名）里出现维护者账号或邮箱是**正当**的：那是别人的版权声明，
 * 删掉反而违规。所以只对这些文件关掉「身份类」规则，路径类规则照旧生效。
 */
const ATTRIBUTION_RE = /^(LICENSE|LICENCE|NOTICE|COPYING|COPYRIGHT|THIRD_PARTY|AUTHORS|CREDITS|README|CHANGELOG)/i

/**
 * 自检夹具里出现的「假 home」名字。仓库自己的 selfcheck 会用这些当例子
 * （`/Users/example/.local/bin`、`/Users/me/docs/report.docx`），它们不是构建机信息。
 * 用 allowlist 而不是放宽整条规则：真正的构建机用户名**不在**这里。
 */
const FIXTURE_HOME_NAMES = new Set(['example', 'me', 'user', 'you', 'test', 'username', 'name', 'foo', 'bar', 'alice', 'bob', 'x', 'u', 'p', 'a'])

const SELF_USER = (() => {
  const fromEnv = process.env.PRIVACY_BUILD_USER
  if (fromEnv) return fromEnv
  try {
    return userInfo().username
  } catch {
    return ''
  }
})()

/**
 * 内部标识：内部测试机名 / 私有域名。注意**不含** `haoyiyin` —— 它现在是公开的
 * AGPL-3.0 版权持有者与 GitHub 仓库 owner，出现在 LICENSE/README 里是正当署名。
 * 随包内容里出现内部机名或私有域名即视为泄露（归属文件除外）。
 */
const INTERNAL_MARKERS = (process.env.PRIVACY_INTERNAL_MARKERS || 'fatiao-internal-host').split(',').map((s) => s.trim()).filter(Boolean)
/**
 * 内部路径片段：任何用户机器上都不该看到。
 * 注意**不含** `/.hermes/` —— 那是本产品自己的数据目录，技能文档里写 `~/.hermes/...` 是正当的；
 * 而构建机上的 `/home/<user>/.hermes/...` 会被 ci-home-path 抓住。
 */
const INTERNAL_PATH_PIECES = ['/fatiao-office/', '\\fatiao-office\\']

const RULES = [
  {
    id: 'ci-home-path',
    why: '构建机（CI/本机）的 home 绝对路径',
    re: /(^|[\s"'(=:,[\]])[\w-]*\/(?:home|Users)\/([A-Za-z0-9._-]+)\//g,
    keep: (m) => {
      const name = m[2]
      if (FIXTURE_HOME_NAMES.has(name)) return false // 自检夹具的假 home
      return true
    },
  },
  {
    id: 'ci-windows-path',
    why: '构建机的 Windows 用户目录',
    re: /[A-Za-z]:\\+Users\\+([A-Za-z0-9._-]+)\\+/g,
    keep: (m) => !FIXTURE_HOME_NAMES.has(m[1]),
  },
  {
    id: 'internal-path',
    why: '内部路径片段（.hermes 缓存 / worktree 名）',
    re: new RegExp(INTERNAL_PATH_PIECES.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g'),
    keep: () => true,
    attributionOk: false, // 归属文件里也不该出现内部路径
  },
  {
    id: 'internal-identity',
    why: '内部测试机名/私有域名',
    re: new RegExp(`\\b(${INTERNAL_MARKERS.join('|')})\\b`, 'gi'),
    keep: () => true,
    attributionOk: true,
  },
  {
    id: 'email',
    // 默认关（见文件头 ENV）。开启时若给了 PRIVACY_MAINTAINER_EMAILS，就只盯这些具体地址。
    enabled: () => process.env.PRIVACY_SCAN_EMAILS === '1',
    why: '邮箱（归属文件里的第三方署名除外）',
    // `icon@2x.png` 这类资产名不是邮箱：TLD 必须是纯字母且 ≥2 位。
    re: /[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}/g,
    keep: (m) => {
      const s = m[0].toLowerCase()
      const wanted = (process.env.PRIVACY_MAINTAINER_EMAILS || '')
        .split(',')
        .map((x) => x.trim().toLowerCase())
        .filter(Boolean)
      if (wanted.length) return wanted.includes(s)
      if (s.endsWith('@2x') || s.endsWith('@3x')) return false
      if (/(^|@)(example|localhost|invalid)\./.test(s)) return false
      if (/@(?:users\.)?noreply\./.test(s)) return false
      return true
    },
    attributionOk: true,
  },
]

function scanFileText(text, relPath) {
  const attribution = ATTRIBUTION_RE.test(relPath.split(sep).pop() || '')
  const hits = []
  for (const rule of RULES) {
    if (rule.enabled && !rule.enabled()) continue
    if (attribution && rule.attributionOk) continue
    rule.re.lastIndex = 0
    let m
    while ((m = rule.re.exec(text)) !== null) {
      if (!rule.keep(m)) continue
      const line = text.slice(0, m.index).split('\n').length
      hits.push({ rule: rule.id, why: rule.why, line, sample: m[0].slice(0, 120).trim() })
      if (m.index === rule.re.lastIndex) rule.re.lastIndex++ // 零宽匹配保护
    }
  }
  return hits
}

function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue
      walk(join(dir, e.name), out)
    } else if (e.isFile()) {
      out.push(join(dir, e.name))
    }
  }
  return out
}

function assertTargetsExist(targets) {
  const missing = targets.filter((t) => !existsSync(t))
  if (missing.length) {
    // fail-closed：目标不存在**不是**「没问题」，而是「没扫到」。
    console.error(`privacy-scan: target(s) not found: ${missing.join(', ')}`)
    process.exit(2)
  }
}

const targets = dirArgs.length ? dirArgs : [...DEFAULT_TARGETS, ...(existsSync(WORKSHOP_STAGE) ? [WORKSHOP_STAGE] : [])]
assertTargetsExist(targets)

const report = []
let scanned = 0
let skipped = 0
for (const root of targets) {
  for (const file of walk(root)) {
    const ext = file.slice(file.lastIndexOf('.')).toLowerCase()
    let st
    try {
      st = statSync(file)
    } catch {
      continue
    }
    if (SKIP_EXT.has(ext) || st.size > MAX_BYTES) {
      skipped++
      continue
    }
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      skipped++
      continue
    }
    if (text.includes('\u0000')) {
      skipped++
      continue
    }
    scanned++
    const hits = scanFileText(text, file)
    if (hits.length) report.push({ file: relative(REPO, file), hits })
  }
}

if (JSON_OUT) {
  console.log(JSON.stringify({ user: SELF_USER, targets: targets.map((t) => relative(REPO, t)), scanned, skipped, findings: report }, null, 2))
} else if (report.length) {
  console.error('privacy-scan: 发现随包内容里的内部信息：\n')
  for (const f of report) for (const h of f.hits) console.error(`  ${f.file}:${h.line}  [${h.rule}] ${h.why} → ${h.sample}`)
  console.error(`\n  ${report.length} file(s) with findings; scanned ${scanned}, skipped ${skipped}.`)
} else if (!QUIET_CLEAN) {
  console.log(`privacy-scan: clean (scanned ${scanned} file(s), skipped ${skipped}) — user "${SELF_USER}"`)
}

process.exit(report.length ? 1 : 0)
