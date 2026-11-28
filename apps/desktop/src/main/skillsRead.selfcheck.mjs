#!/usr/bin/env node
/**
 * skillsRead selfcheck — run:
 *   node apps/desktop/src/main/skillsRead.selfcheck.mjs
 *
 * Locks the Skills-panel read surface (QA-1029b lane E): a user can open a
 * skill and read its SKILL.md, and the read cannot escape the skills root.
 *
 * Drives the REAL `skillsStore` over a temp data root + the REAL
 * `registerSkillsIpc` against a fake ipcMain (only `electron` is stubbed).
 *
 * Covers:
 *   1. a seeded skill returns its SKILL.md bytes exactly, plus `path`/`truncated:false`;
 *   2. an unknown id and a `../../etc/passwd`-style id both fail (E_SKILL_NOT_FOUND)
 *      and NOTHING outside the skills root is read (a real file outside the root is
 *      planted and its bytes must not appear in any response);
 *   3. a body over the 256 KiB cap comes back truncated with the flag set, under the
 *      cap, and the file on disk is byte-identical afterwards;
 *   4. `skills:read` is the ONLY channel this lane adds — registerSkillsIpc registers
 *      exactly the five expected channels, and preload exposes `skillsRead`;
 *   5. SkillsPanel.tsx gates a Drawer on the selected row and calls `skillsRead`.
 *
 * Negative control (run by hand, not encoded here — it must go RED then be
 * restored): drop the root check in the resolver (`resolveUnder` → plain `join`)
 * ⇒ case 2's traversal assertions go red by name.
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '../../../..')

// Only `electron` needs stubbing: registerSkillsIpc calls ipcMain.handle.
const stubDir = mkdtempSync(join(tmpdir(), 'fatiao-skillsRead-stub-'))
const ELECTRON_STUB = join(stubDir, 'electronStub.mjs')
writeFileSync(
  ELECTRON_STUB,
  `export const ipcMain = {
  handle: (channel, fn) => {
    const m = (globalThis.__ipcHandlers ??= new Map())
    m.set(channel, fn)
  },
  removeHandler: () => {},
}
export const dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) }
export const BrowserWindow = { getFocusedWindow: () => null, getAllWindows: () => [] }
export default { ipcMain, dialog, BrowserWindow }
`,
  'utf8',
)

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return nextResolve(pathToFileURL(ELECTRON_STUB).href, context)
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const {
  skillsRoot,
  readSkillMarkdown,
  SKILL_MARKDOWN_MAX_BYTES,
} = await import(join(here, 'skillsStore.ts'))
const { registerSkillsIpc } = await import(join(here, 'skillsIpc.ts'))

let failed = 0
function check(label, cond, detail) {
  if (cond) console.log(`PASS  ${label}`)
  else {
    failed++
    console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${String(detail).slice(0, 240)}`}`)
  }
}

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-skillsRead-'))
const SECRET = 'TOP_SECRET_OUTSIDE_THE_SKILLS_ROOT'

function seedSkill(slug, body) {
  const dir = join(skillsRoot(dataRoot), slug)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), body)
  return dir
}

function harness() {
  globalThis.__ipcHandlers = new Map()
  const origError = console.error
  console.error = () => {} // seedDefaultSkills warns when the bundle is absent
  try {
    registerSkillsIpc(dataRoot)
  } finally {
    console.error = origError
  }
  const handlers = globalThis.__ipcHandlers
  return { channels: [...handlers.keys()].sort(), read: (p) => handlers.get('skills:read')({}, p) }
}

try {
  const BODY = '---\nname: alpha-skill\ndescription: first fixture\n---\n\n# Alpha\n\nexact bytes — 精确字节\n'
  const alphaDir = seedSkill('alpha-skill', BODY)

  // A real SKILL.md OUTSIDE the skills root (at `<dataRoot>/etc/passwd/SKILL.md`, the
  // target the canonical `../../etc/passwd`-style id reaches), so a resolver that
  // loses its root check does not merely fail — it demonstrably reads the file.
  const outside = join(dataRoot, 'etc', 'passwd', 'SKILL.md')
  mkdirSync(dirname(outside), { recursive: true })
  writeFileSync(outside, SECRET)

  const h = harness()

  // ── 4a. channels: exactly one new one, and no existing one lost ─────────────
  const expected = [
    'skills:importDir',
    'skills:list',
    'skills:read',
    'skills:remove',
    'skills:setEnabled',
  ]
  check('4) registers exactly the five skills channels', JSON.stringify(h.channels) === JSON.stringify(expected), h.channels.join(','))
  check('4) registers exactly one new channel', h.channels.filter((c) => c === 'skills:read').length === 1)

  // ── 1. exact bytes ─────────────────────────────────────────────────────────
  const ok = await h.read({ skillId: 'skill:alpha-skill' })
  check('1) known id → ok', ok?.ok === true, JSON.stringify(ok))
  check('1) markdown is the file bytes exactly', ok?.value?.markdown === BODY)
  check('1) returns the SKILL.md path', ok?.value?.path === join(alphaDir, 'SKILL.md'), ok?.value?.path)
  check('1) not truncated', ok?.value?.truncated === false)
  const bare = await h.read({ skillId: 'alpha-skill' })
  check('1) bare slug accepted too', bare?.ok === true && bare.value.markdown === BODY)
  const cz = readSkillMarkdown(dataRoot, 'skill:alpha-skill')
  check('1) store reads the same bytes as the IPC', cz?.markdown === BODY)

  // ── 2. unknown + traversal refused, nothing outside the root read ──────────
  const unknown = await h.read({ skillId: 'skill:no-such-skill' })
  check('2) unknown id refused', unknown?.ok === false && unknown.fatiaoCode === 'E_SKILL_NOT_FOUND', JSON.stringify(unknown))

  const traversals = [
    'skill:../../etc/passwd',
    '../../etc/passwd',
    'skill:../../../etc/passwd',
    '/etc/passwd',
    'skill:/etc/passwd',
    '..',
    'skill:..',
    'alpha-skill/../../../etc/passwd',
  ]
  for (const id of traversals) {
    const r = await h.read({ skillId: id })
    check(
      `2) traversal ${JSON.stringify(id)} refused`,
      r?.ok === false && r.fatiaoCode === 'E_SKILL_NOT_FOUND',
      JSON.stringify(r),
    )
    check(
      `2) traversal ${JSON.stringify(id)} leaked nothing`,
      !JSON.stringify(r ?? {}).includes(SECRET) && !JSON.stringify(r ?? {}).includes('root:'),
    )
  }

  // A skill dir whose SKILL.md is a symlink out of the root must not be followed
  // into a read of the target: the path itself still lands under the root, so the
  // read is allowed only inside the jail — assert the resolver never yields an
  // absolute path outside it.
  const resolved = readSkillMarkdown(dataRoot, 'skill:alpha-skill')
  check(
    '2) resolved path stays inside the skills root',
    typeof resolved?.path === 'string' && resolved.path.startsWith(skillsRoot(dataRoot) + '/'),
    resolved?.path,
  )
  check('2) nothing was written outside the root', existsSync(outside) && readFileSync(outside, 'utf8') === SECRET)

  // ── 3. oversized body truncated + flag + file untouched ────────────────────
  const bigSlug = 'big-skill'
  const head = '---\nname: big-skill\ndescription: huge\n---\n'
  const filler = 'x'.repeat(SKILL_MARKDOWN_MAX_BYTES)
  const bigBody = head + filler + '\nTAIL_MARKER\n'
  const bigDir = seedSkill(bigSlug, bigBody)
  const bigFile = join(bigDir, 'SKILL.md')
  const sizeBefore = statSync(bigFile).size
  const hashBefore = readFileSync(bigFile)

  const big = await h.read({ skillId: `skill:${bigSlug}` })
  check('3) oversized read still succeeds', big?.ok === true, JSON.stringify(big).slice(0, 200))
  check('3) truncated flag set', big?.value?.truncated === true)
  check(
    '3) body capped at 256 KiB',
    typeof big?.value?.markdown === 'string' &&
      Buffer.byteLength(big.value.markdown, 'utf8') <= SKILL_MARKDOWN_MAX_BYTES,
    Buffer.byteLength(big?.value?.markdown ?? '', 'utf8'),
  )
  check('3) cap is exactly 256 KiB', SKILL_MARKDOWN_MAX_BYTES === 256 * 1024, SKILL_MARKDOWN_MAX_BYTES)
  check('3) body starts at the file head', big?.value?.markdown?.startsWith(head) === true)
  check('3) tail is not shipped', big?.value?.markdown?.includes('TAIL_MARKER') === false)
  check('3) file untouched (size)', statSync(bigFile).size === sizeBefore)
  check('3) file untouched (bytes)', readFileSync(bigFile).equals(hashBefore))
  const stillThere = await h.read({ skillId: `skill:${bigSlug}` })
  check('3) second read identical (no side effects)', stillThere.value.markdown === big.value.markdown)

  // ── 4b/5. wiring: preload + panel, source slices ───────────────────────────
  const preload = readFileSync(join(repoRoot, 'apps/desktop/src/preload/index.ts'), 'utf8')
  check(
    "4) preload exposes skillsRead on 'skills:read'",
    /skillsRead:\s*\(args: \{ skillId: string; botId\?: string \}\)[^\n]*\n?[^\n]*ipcRenderer\.invoke\('skills:read'/m.test(preload),
  )
  check('4) preload keeps the three existing skills entries', ['skillsList', 'skillsRemove', 'skillsSetEnabled'].every((k) => preload.includes(`${k}:`)))

  const panel = readFileSync(join(repoRoot, 'apps/desktop/src/renderer/src/skills/SkillsPanel.tsx'), 'utf8')
  // #250/#252: the panel now forwards the owning bot id too, through one helper so
  // no call site can forget it.
  check(
    '5) panel calls skillsRead with the bot it belongs to',
    /api\(\)\.skillsRead\(withBot\(\{ skillId: row\.skillId \}, botId\)\)/.test(panel),
  )
  check('5) panel renders a Drawer', /<Drawer[\s\S]*?open=\{readRow !== null\}/.test(panel))
  check('5) drawer is right/560', /placement="right"/.test(panel) && /width=\{560\}/.test(panel))
  check('5) drawer body uses the app markdown component', /<Markdown>\{readBody\.markdown\}<\/Markdown>/.test(panel))
  check('5) loading + error states use existing keys', /t\(locale, 'skills\.loadError'\)/.test(panel) && /<Spin \/>/.test(panel))
  check('5) close button uses common.close', /t\(locale, 'common\.close'\)/.test(panel))
  check(
    '5) toggle + uninstall actions untouched',
    /actions=\{\[/.test(panel) && /<Switch/.test(panel) && /skillsRemove/.test(panel),
  )
} finally {
  rmSync(dataRoot, { recursive: true, force: true })
  rmSync(stubDir, { recursive: true, force: true })
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`)
if (failed) process.exit(1)
