/**
 * Every bundled skill must survive pi's STRICT YAML frontmatter parse.
 *
 * Why: pi loads skills with the `yaml` package and, on a parse error or a missing description, returns
 * `{ skill: null }` with only a diagnostic (core/skills.js) — the skill is dropped SILENTLY, so the
 * agent never sees it and "the agent ignored the skill" looks like a model problem. That shipped once:
 * a rewritten description contained inner quotes (`keynote / "pitch deck" / ...`), YAML closed the
 * scalar early, the tail parsed as a nested mapping, and `html-slides` was invisible for hours.
 *
 * run: node apps/desktop/src/main/skillFrontmatter.selfcheck.mjs
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const YAML = require('yaml')

const here = dirname(fileURLToPath(import.meta.url))
const bundled = join(here, '..', '..', 'resources', 'skills')

let n = 0
let failed = 0
const ok = (cond, label) => {
  n++
  if (!cond) {
    failed++
    console.log(`FAIL ${label}`)
  }
}

ok(existsSync(bundled), `bundled skills dir exists (${bundled})`)

const slugs = readdirSync(bundled, { withFileTypes: true })
  .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
  .map((d) => d.name)
ok(slugs.length > 10, `found skill dirs (${slugs.length})`)

for (const slug of slugs) {
  const file = join(bundled, slug, 'SKILL.md')
  if (!existsSync(file)) continue
  const raw = readFileSync(file, 'utf8')
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw.replace(/^\uFEFF/, ''))
  ok(!!m, `${slug}: has a frontmatter block`)
  if (!m) continue
  let fm = null
  try {
    fm = YAML.parse(m[1])
  } catch (e) {
    ok(false, `${slug}: frontmatter parses as YAML — ${String(e.message).split('\n')[0]}`)
    continue
  }
  ok(fm && typeof fm === 'object', `${slug}: frontmatter is a mapping`)
  ok(fm?.name === slug, `${slug}: frontmatter name matches the directory (got ${JSON.stringify(fm?.name)})`)
  ok(typeof fm?.description === 'string' && fm.description.trim().length > 0, `${slug}: has a non-empty description`)
  // pi reads this list verbatim; a description that lost its tail would still parse but mislead.
  ok(typeof fm?.description === 'string' && fm.description.length > 20, `${slug}: description is not truncated`)
}

if (failed) {
  console.log(`\nFAILED ${failed}/${n}`)
  process.exit(1)
}
console.log(`skillFrontmatter.selfcheck PASS (${n} assertions over ${slugs.length} skills)`)
