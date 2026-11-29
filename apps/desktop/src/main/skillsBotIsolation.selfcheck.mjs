#!/usr/bin/env node
/**
 * skillsBotIsolation selfcheck — run:
 *   node --import tsx apps/desktop/src/main/skillsBotIsolation.selfcheck.mjs
 *
 * #250 — skills are per bot. The global pool is retired: `default` keeps the
 * legacy `<dataRoot>/agent/skills` dir (so an existing install loses nothing),
 * every other bot owns `<dataRoot>/bots/<botId>/skills/`, and a bot with an
 * empty (or missing) skills dir resolves `[]` — it NEVER inherits the default
 * bot's skills, or a sibling bot's.
 *
 * Covers:
 *   1. path layout: default = legacy dir, custom bot = bots/<id>/skills, and an
 *      unsafe botId is refused before it can become a path segment;
 *   2. fail-closed: missing dir AND empty dir both resolve [], on both
 *      `resolveEnabledSkillPaths` and `resolveRunSkillPaths` (omitted requested);
 *   3. no leak in either direction: default never sees a bot's skill, a bot
 *      never sees `default`'s or a sibling bot's;
 *   4. install / toggle / delete are scoped: the disabled list, the tombstone
 *      and the skill dir all land inside the bot's own folder, and the same
 *      slug in another bot is untouched;
 *   5. read is scoped + still jailed (a sibling bot's slug and a `..` id fail);
 *   6. wiring: skillsIpc / preload / env.d.ts all carry the optional `botId`
 *      (omitted ⇒ `default`), and nothing reintroduces a global-skills fallback.
 *
 * Mutation proof (run by hand, twice, both must go RED by name then GREEN again):
 *   a. `skillsRoot`: drop the `botId === DEFAULT_BOT_ID` branch so every bot
 *      reads the legacy dir ⇒ the no-leak + fail-closed cases go red;
 *   b. `resolveEnabledSkillPaths`: `if (paths.length === 0) return
 *      resolveEnabledSkillPaths(dataRoot)` (inherit the default pool) ⇒ case 2
 *      goes red by name.
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '../../../..')

const {
  skillsRoot,
  listSkills,
  readSkillMarkdown,
  setSkillEnabled,
  removeSkill,
  importSkillDir,
  resolveEnabledSkillPaths,
} = await import('./skillsStore.ts')
const { resolveRunSkillPaths } = await import('./agent/skillPaths.ts')

let passed = 0
let failed = 0
function check(label, cond) {
  if (cond) {
    passed++
    console.log('PASS', label)
  } else {
    failed++
    console.log('FAIL', label)
  }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)

const root = mkdtempSync(join(tmpdir(), 'fatiao-skillsBotIsolation-'))
const writeSkill = (dir, name, description) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`)
}
const readJson = (p) => JSON.parse(readFileSync(p, 'utf-8'))

try {
  // Fixture: default bot has `alpha`, bot-a has `beta`, bot-b has `delta`.
  writeSkill(join(root, 'agent', 'skills', 'alpha'), 'alpha', 'default skill')
  writeSkill(join(root, 'bots', 'bot-a', 'skills', 'beta'), 'beta', 'a skill')
  writeSkill(join(root, 'bots', 'bot-b', 'skills', 'delta'), 'delta', 'b skill')

  // ── 1. layout ──────────────────────────────────────────────────────────────
  check('1) default keeps the legacy agent/skills dir', skillsRoot(root) === resolve(join(root, 'agent', 'skills')))
  check("1) explicit 'default' is the legacy dir", skillsRoot(root, 'default') === skillsRoot(root))
  check('1) custom bot owns bots/<id>/skills', skillsRoot(root, 'bot-a') === resolve(join(root, 'bots', 'bot-a', 'skills')))
  for (const bad of ['../evil', 'a/b', '..', '', 'bot a']) {
    let threw = false
    try {
      skillsRoot(root, bad)
    } catch {
      threw = true
    }
    check(`1) unsafe botId ${JSON.stringify(bad)} is refused`, threw)
  }

  // ── 3a. no leak in either direction ────────────────────────────────────────
  const defaultRows = listSkills(root).map((r) => r.slug)
  const botARows = listSkills(root, 'bot-a').map((r) => r.slug)
  check('3) default lists only its own skill', eq(defaultRows, ['alpha']))
  check('3) bot-a lists only its own skill', eq(botARows, ['beta']))

  // ── 2. fail-closed ─────────────────────────────────────────────────────────
  const missingDir = resolveEnabledSkillPaths(root, 'bot-missing')
  check('2) missing skills dir resolves [] (no default leak)', eq(missingDir, []))
  const missingRun = resolveRunSkillPaths({ dataRoot: root, botId: 'bot-missing' })
  check('2) resolveRunSkillPaths(omitted, missing bot) = ok + []', missingRun.ok === true && eq(missingRun.paths, []))
  mkdirSync(join(root, 'bots', 'bot-empty', 'skills'), { recursive: true })
  check('2) empty skills dir resolves [] (no default leak)', eq(resolveEnabledSkillPaths(root, 'bot-empty'), []))
  check('2) empty skills dir lists []', eq(listSkills(root, 'bot-empty'), []))
  check('2) explicit [] stays [] for a bot with skills', eq(resolveRunSkillPaths({ dataRoot: root, requested: [], botId: 'bot-a' }).paths, []))
  check(
    '2) default still resolves while a bot is fail-closed',
    !eq(resolveEnabledSkillPaths(root), []) && eq(resolveEnabledSkillPaths(root, 'bot-missing'), []),
  )
  check(
    '3) default never sees a bot skill',
    resolveEnabledSkillPaths(root).every((p) => !p.includes(`${join('bots', 'bot-')}`)),
  )
  check(
    '3) bot-a never sees default/sibling skills',
    resolveEnabledSkillPaths(root, 'bot-a').every((p) => p.startsWith(skillsRoot(root, 'bot-a') + '/')),
  )
  check(
    '3) bot-b never sees bot-a',
    eq(resolveEnabledSkillPaths(root, 'bot-b').map((p) => p.split('/').pop()), ['delta']),
  )

  // ── 5. read is scoped + jailed ─────────────────────────────────────────────
  const readA = readSkillMarkdown(root, 'skill:beta', 'bot-a')
  check('5) bot read resolves inside its own root', !!readA && readA.path.startsWith(skillsRoot(root, 'bot-a') + '/'))
  check("5) default cannot read a bot's skill", readSkillMarkdown(root, 'skill:beta') === null)
  check("5) bot cannot read default's skill", readSkillMarkdown(root, 'skill:alpha', 'bot-a') === null)
  check('5) traversal id is still refused', readSkillMarkdown(root, 'skill:..%2f..', 'bot-a') === null)

  // ── 4. toggle scoped ───────────────────────────────────────────────────────
  const off = setSkillEnabled(root, 'skill:beta', false, 'bot-a')
  check('4) bot toggle off succeeds', off.ok === true && off.row?.enabled === false)
  check('4) bot toggle off empties the bot set', eq(resolveEnabledSkillPaths(root, 'bot-a'), []))
  check('4) default set untouched by the bot toggle', eq(listSkills(root).map((r) => r.slug), ['alpha']))
  const botDisabled = join(root, 'bots', 'bot-a', 'skills', 'disabled.json')
  check('4) disabled list lives inside the bot folder', existsSync(botDisabled) && readJson(botDisabled).includes('beta'))
  check(
    '4) default disabled list was not written',
    !existsSync(join(root, 'agent', 'skills', 'disabled.json')) ||
      !readJson(join(root, 'agent', 'skills', 'disabled.json')).includes('beta'),
  )
  setSkillEnabled(root, 'skill:beta', true, 'bot-a')
  check('4) bot toggle back on', eq(resolveEnabledSkillPaths(root, 'bot-a').map((p) => p.split('/').pop()), ['beta']))

  // ── 4. install scoped ──────────────────────────────────────────────────────
  const srcDir = mkdtempSync(join(tmpdir(), 'fatiao-skillsBotIsolation-src-'))
  writeSkill(join(srcDir, 'gamma'), 'gamma', 'installed into a bot')
  const row = importSkillDir(root, join(srcDir, 'gamma'), { botId: 'bot-a' })
  check('4) install lands in the bot dir', row.slug === 'gamma' && existsSync(join(root, 'bots', 'bot-a', 'skills', 'gamma', 'SKILL.md')))
  check('4) install does not leak into default', !existsSync(join(root, 'agent', 'skills', 'gamma')))
  check('4) install does not leak into a sibling bot', !existsSync(join(root, 'bots', 'bot-b', 'skills', 'gamma')))
  check('4) default list unchanged by the install', eq(listSkills(root).map((r) => r.slug), ['alpha']))
  rmSync(srcDir, { recursive: true, force: true })

  // ── 4. delete scoped (+ same slug in another bot survives) ─────────────────
  writeSkill(join(root, 'bots', 'bot-b', 'skills', 'gamma'), 'gamma', 'b own gamma')
  const del = removeSkill(root, 'skill:gamma', 'bot-a')
  check('4) delete removes only from the named bot', del.removed === true && !existsSync(join(root, 'bots', 'bot-a', 'skills', 'gamma')))
  check('4) same slug in another bot survives', existsSync(join(root, 'bots', 'bot-b', 'skills', 'gamma', 'SKILL.md')))
  check('4) default never had the slug', !existsSync(join(root, 'agent', 'skills', 'gamma')))
  const botTombstone = join(root, 'bots', 'bot-a', 'skills', 'uninstalled.json')
  check('4) tombstone lands inside the bot folder', existsSync(botTombstone) && readJson(botTombstone).includes('gamma'))
  check('4) no default-level tombstone was written', !existsSync(join(root, 'agent', 'skills', 'uninstalled.json')))
  check('4) bot-b list untouched by the delete', eq(listSkills(root, 'bot-b').map((r) => r.slug), ['delta', 'gamma']))

  // ── 6. IPC / preload / env wiring ──────────────────────────────────────────
  const ipc = readFileSync(join(here, 'skillsIpc.ts'), 'utf8')
  // #265 — `skills:list` also answers the shared catalog view (`{catalog:true}`), which
  // is `listSkills` with no bot (the pre-#250 union), so it must branch on the scope
  // instead of always forwarding one bot's switches. Import stays strictly scoped.
  check(
    '6) list + import take a bot scope',
    /const botId = catalog \? undefined : scopeOf\(params\)/.test(ipc) &&
      /skillsList: \(args\?: \{ botId\?: string; catalog\?: boolean \}\)/.test(
        readFileSync(join(repoRoot, 'apps/desktop/src/renderer/src/env.d.ts'), 'utf8'),
      ) &&
      /botId: scopeOf\(params\)/.test(ipc),
  )
  check(
    '6) read/toggle/remove forward the parsed botId',
    /readSkillMarkdown\(dataRoot, parsed\.data\.skillId, parsed\.data\.botId\)/.test(ipc) &&
      /removeSkill\(dataRoot, parsed\.data\.skillId, parsed\.data\.botId\)/.test(ipc) &&
      /parsed\.data\.enabled,\s*parsed\.data\.botId,/.test(ipc),
  )
  const preload = readFileSync(join(repoRoot, 'apps/desktop/src/preload/index.ts'), 'utf8')
  check(
    '6) preload accepts an optional botId on every skills channel',
    ['skillsList', 'skillsRead', 'skillsRemove', 'skillsSetEnabled', 'skillsImportDir'].every((k) =>
      new RegExp(`${k}: \\(args\\??: \\{[^)]*botId\\?: string`).test(preload),
    ),
  )
  const envDts = readFileSync(join(repoRoot, 'apps/desktop/src/renderer/src/env.d.ts'), 'utf8')
  check(
    '6) env.d.ts mirrors the optional botId',
    /skillsList: \(args\?: \{ botId\?: string; catalog\?: boolean \}\)/.test(envDts) &&
      /skillsImportDir: \(args\?: \{ botId\?: string \}\)/.test(envDts),
  )
  const store = readFileSync(join(here, 'skillsStore.ts'), 'utf8')
  check('6) no global-pool inheritance flag survives', !/inheritGlobalSkills/.test(store))
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
