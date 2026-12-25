#!/usr/bin/env node
/**
 * skillPathsPort selfcheck — run:
 *   node apps/desktop/src/main/agent/skillPathsPort.selfcheck.mjs
 *
 * Guards the agent-bot host port (plan 2026-09-29 §3):
 *   1. resolveRunSkillPaths validation matrix — every requested entry must be an
 *      existing directory inside dataRoot after realpath; "" omitted → global
 *      enabled set; explicit [] → no skills (fail-closed per plan §3).
 *   2. Source guards — BOTH seats (inproc / sandbox) read the new input, both
 *      keep the global fallback when it is absent, and the resident-session
 *      prompt fingerprint still receives the resolved skill set.
 *
 * Offline: temp dataRoot fixture only, no network, no electron.
 */
import { registerHooks } from 'node:module'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

registerHooks({
  resolve(specifier, context, nextResolve) {
    // Only rewrite OUR extensionless relative imports. A global rewrite also
    // hits pi's own dist files (which are .js) and breaks them.
    if (
      /[\\/]src[\\/]main[\\/]agent[\\/]/.test(context.parentURL ?? '') &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const HERE = dirname(fileURLToPath(import.meta.url))
const MAIN = dirname(HERE)
const { resolveRunSkillPaths } = await import('./skillPaths.ts')
const { resolveEnabledSkillPaths } = await import('../skillsStore.ts')

let failed = 0
function check(cond, label) {
  if (cond) console.log(`PASS: ${label}`)
  else {
    failed++
    console.error(`FAIL: ${label}`)
  }
}

// ── fixture ────────────────────────────────────────────────────────────────
const root = mkdtempSync(join(tmpdir(), 'fatiao-skillpaths-'))
const outside = mkdtempSync(join(tmpdir(), 'fatiao-skillpaths-out-'))
try {
  const globalSkill = join(root, 'agent', 'skills', 'global-a')
  const ownSkill = join(root, 'agent', 'plugins', 'agents', 'data', 'agents', 'a1', 'skills', 'own')
  const ownSkill2 = join(root, 'agent', 'plugins', 'agents', 'data', 'agents', 'a1', 'skills', 'own2')
  for (const d of [globalSkill, ownSkill, ownSkill2, outside]) mkdirSync(d, { recursive: true })
  writeFileSync(join(globalSkill, 'SKILL.md'), '# global\n')
  writeFileSync(join(ownSkill, 'SKILL.md'), '# own\n')
  const plainFile = join(root, 'agent', 'plain.txt')
  writeFileSync(plainFile, 'not a dir\n')

  // ── 1. validation matrix ─────────────────────────────────────────────────
  const omitted = resolveRunSkillPaths({ dataRoot: root })
  check(omitted.ok === true && Array.isArray(omitted.paths), 'omitted requested → ok')
  check(
    JSON.stringify(omitted.paths) === JSON.stringify(resolveEnabledSkillPaths(root)),
    'omitted requested → global enabled set (today behaviour unchanged)',
  )
  check(omitted.paths.includes(globalSkill), 'omitted requested → picks up a real global skill dir')

  const empty = resolveRunSkillPaths({ dataRoot: root, requested: [] })
  check(empty.ok === true && empty.paths.length === 0, 'empty list = no skills (plan §3 fail-closed)')

  const inside = resolveRunSkillPaths({ dataRoot: root, requested: [ownSkill, ownSkill2] })
  check(
    inside.ok === true && inside.paths.length === 2 && inside.paths[0].endsWith('own'),
    'inside-dataRoot dirs accepted, order preserved',
  )

  const selfRoot = resolveRunSkillPaths({ dataRoot: root, requested: [root] })
  check(selfRoot.ok === false && /escapes dataRoot/.test(selfRoot.error), 'dataRoot itself rejected as a skill dir')

  const escaped = resolveRunSkillPaths({ dataRoot: root, requested: [outside] })
  check(escaped.ok === false && escaped.error.includes(outside), 'outside dataRoot rejected (path named in error)')

  const dotdot = resolveRunSkillPaths({ dataRoot: root, requested: [join(root, 'agent', '..', '..', '..')] })
  check(dotdot.ok === false, '.. traversal escape rejected')

  const relativePath = resolveRunSkillPaths({ dataRoot: root, requested: ['relative/skill'] })
  check(relativePath.ok === false && /absolute/.test(relativePath.error), 'relative path rejected')

  const fileEntry = resolveRunSkillPaths({ dataRoot: root, requested: [plainFile] })
  check(fileEntry.ok === false && /not a directory/.test(fileEntry.error), 'plain file rejected')

  const missing = resolveRunSkillPaths({ dataRoot: root, requested: [join(root, 'agent', 'nope')] })
  check(missing.ok === false && missing.error.includes('nope'), 'missing dir rejected (path named in error)')

  const junk = resolveRunSkillPaths({ dataRoot: root, requested: 'not-an-array' })
  check(junk.ok === false, 'non-array requested rejected')

  // symlink escape (POSIX; skipped when the OS refuses to create the symlink)
  const linkOut = join(root, 'agent', 'link-out')
  const linkIn = join(root, 'agent', 'link-in')
  let symlinkTried = false
  try {
    symlinkSync(outside, linkOut)
    symlinkSync(ownSkill, linkIn)
    symlinkTried = true
  } catch {
    /* EPERM on some platforms — covered by the .. / outside cases above */
  }
  if (symlinkTried) {
    const symEscape = resolveRunSkillPaths({ dataRoot: root, requested: [linkOut] })
    check(symEscape.ok === false, 'symlink escape rejected')
    const symInside = resolveRunSkillPaths({ dataRoot: root, requested: [linkIn] })
    check(
      symInside.ok === true && symInside.paths[0].endsWith('own'),
      'symlink inside dataRoot accepted + realpath returned',
    )
  } else {
    console.log('SKIP: symlink escape (symlinkSync unsupported on this platform)')
  }

  // ── 1b. real pi loader: the resolved set is what the model sees ─────────────
  // agent-bot skill isolation, end to end through the SAME loader call piSession
  // makes (noSkills + additionalSkillPaths). Two agents ship a SAME-NAMED skill
  // with different bodies plus a global same-name copy.
  const a1Same = join(root, 'agent', 'plugins', 'agents', 'data', 'agents', 'a1', 'skills', 'same')
  const a2Same = join(root, 'agent', 'plugins', 'agents', 'data', 'agents', 'a2', 'skills', 'same')
  const globalSame = join(root, 'agent', 'skills', 'same')
  const globalOther = join(root, 'agent', 'skills', 'other-g')
  const skillDoc = (slug, body) => `---\nname: '${slug}'\ndescription: 'd ${body}'\n---\n\n${body}\n`
  for (const [dir, body] of [[a1Same, 'A-BODY'], [a2Same, 'B-BODY'], [globalSame, 'G-BODY'], [globalOther, 'OTHER-BODY']]) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), skillDoc(dir.split('/').pop(), body))
  }
  const { DefaultResourceLoader } = await import('@earendil-works/pi-coding-agent')
  const loadSkills = async (paths) => {
    const loader = new DefaultResourceLoader({
      cwd: join(root, 'load-cwd'),
      agentDir: join(root, 'load-agentdir'),
      noSkills: true,
      noExtensions: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      additionalSkillPaths: paths,
    })
    await loader.reload()
    return loader.getSkills()
  }
  const skillBodies = (result) =>
    result.skills.map((s) => readFileSync(s.filePath, 'utf8')).join('\n')

  const runA = resolveRunSkillPaths({ dataRoot: root, requested: [a1Same] })
  const loadedA = await loadSkills(runA.paths)
  check(
    loadedA.skills.length === 1 && loadedA.skills[0].filePath.includes(join('agents', 'a1', 'skills', 'same')),
    'agent A run loads exactly A\u2019s own skill dir',
  )
  check(/A-BODY/.test(skillBodies(loadedA)) && !/B-BODY/.test(skillBodies(loadedA)), 'agent A never sees agent B\u2019s body')

  const runB = resolveRunSkillPaths({ dataRoot: root, requested: [a2Same] })
  const loadedB = await loadSkills(runB.paths)
  check(
    loadedB.skills.length === 1 && loadedB.skills[0].filePath.includes(join('agents', 'a2', 'skills', 'same')),
    'agent B run loads exactly B\u2019s own skill dir',
  )
  check(/B-BODY/.test(skillBodies(loadedB)) && !/A-BODY/.test(skillBodies(loadedB)), 'agent B never sees agent A\u2019s body')

  const loadedEmpty = await loadSkills(empty.paths)
  check(
    empty.paths.length === 0 && loadedEmpty.skills.length === 0 && loadedEmpty.diagnostics.length === 0,
    'explicit [] loads ZERO skills while global skill dirs exist (no global fallback)',
  )

  const runReuse = resolveRunSkillPaths({ dataRoot: root, requested: [a1Same, globalSame, globalOther] })
  const loadedReuse = await loadSkills(runReuse.paths)
  check(
    loadedReuse.skills.map((s) => s.name).sort().join(',') === 'other-g,same',
    'reuse on: own + global skills load (deduped by name)',
  )
  check(
    loadedReuse.skills.find((s) => s.name === 'same').filePath.includes(join('agents', 'a1', 'skills', 'same')),
    'reuse on: the agent\u2019s own skill wins the same-name collision (own paths come first)',
  )

  // ── 2. source guards: both seats read the input, both keep the fallback ──
  const src = (rel) => readFileSync(join(MAIN, rel), 'utf8')
  const count = (text, re) => (text.match(re) ?? []).length
  const piSession = src('agent/piSession.ts')
  const workerHost = src('agent/sandbox/workerHost.ts')
  const agentWorker = src('agent/sandbox/agentWorker.ts')
  const protocol = src('agent/sandbox/protocol.ts')
  const agentIpc = src('agentIpc.ts')
  const runAgentGoal = src('agent/runAgentGoal.ts')
  const childSession = src('agent/childSession.ts')

  check(/skillPaths\?: string\[\]/.test(runAgentGoal), 'RunAgentGoalOpts declares skillPaths')
  check(/skillPaths\?: string\[\]/.test(protocol), 'sandbox start payload declares skillPaths')

  // inproc seat
  check(/resolveRunSkillPaths\(\{ dataRoot, requested: opts\.skillPaths \}\)/.test(piSession), 'inproc: resolves the per-run input')
  check(/additionalSkillPaths:\s*runSkillPaths/.test(piSession), 'inproc: loader consumes the resolved set')
  // #250 — the fallback is the run's OWN bot's enabled set, never the global one.
  check(
    /resolveEnabledSkillPaths\(dr,\s*opts\.botId\s*\?\?\s*DEFAULT_BOT_ID\)/.test(workerHost),
    'sandbox: host resolves per-bot fallback in workerHost',
  )

  // sandbox seat: host resolves + puts it in the start payload + identity
  check(
    /resolveRunSkillPaths\(\{ dataRoot: dr, requested: opts\.skillPaths \}\)/.test(workerHost),
    'sandbox: host resolves the per-run input',
  )
  const identityCall = (/computeWorkerIdentity\(dr, \{([\s\S]*?)\n\s*\}\)/.exec(workerHost) || [])[1] || ''
  check(
    /\bkbs: opts\.kbs,/.test(identityCall) &&
      /\bskillPaths: skillResolution\.paths,/.test(identityCall) &&
      /\bbotId: opts\.botId\b/.test(identityCall),
    'sandbox: resolved set joins the worker identity with botId (stale prompt impossible)',
  )
  check(/\.\.\.\(skillPaths !== undefined \? \{ skillPaths \} : \{\}\)/.test(workerHost), 'sandbox: start payload carries skillPaths')
  check(
    /opts\.skillPaths !== undefined/.test(workerHost) && /resolveEnabledSkillPaths\(dr, opts\.botId \?\? DEFAULT_BOT_ID\)/.test(workerHost),
    'sandbox: global fallback when no per-run input (per-bot)',
  )
  check(
    /const enabledSkillPaths = start\.skillPaths \?\? resolveEnabledSkillPaths\(dataRoot,\s*botId\)/.test(agentWorker),
    'sandbox worker: payload wins, `??` passes botId for per-bot fallback',
  )
  check(
    /additionalSkillPaths:\s*enabledSkillPaths/.test(agentWorker),
    'sandbox worker: the payload-resolved set reaches the pi loader (not the global set)',
  )

  // wiring: agentIpc passes it to both seats and the queue carries it.
  // #250 — agentIpc resolves the ENABLED set for the run's own bot when the
  // caller expressed no preference, and hands that same set to both seats.
  check(
    /resolveEnabledSkillPaths\(resolveLlmDataRoot\(\), runBotId\)/.test(agentIpc),
    'agentIpc: skills resolved for the run bot',
  )
  check(count(agentIpc, /skillPaths: botSkillPaths,/g) === 2, 'agentIpc: both seats receive skillPaths')
  check(/item\.skillPaths/.test(agentIpc), 'agentIpc: FIFO queue drains carry skillPaths')
  check(/skillPaths,/.test(agentIpc), 'agentIpc: enqueue carries skillPaths')

  // fingerprint: a changed skill set must rebuild the resident session
  check(
    /computePromptInputsFingerprint\(\{\s*skillPaths:\s*runSkillPaths,/.test(piSession),
    'fingerprint receives the resolved per-run skill set',
  )

  // subagents stay skill-less (out of scope)
  check(
    /additionalSkillPaths: \[\]/.test(childSession) && !/skillPaths/.test(childSession),
    'childSession stays skill-less (subagents out of scope)',
  )
} finally {
  rmSync(root, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
}

console.log(failed === 0 ? 'ALL PASS' : `FAILED: ${failed}`)
process.exit(failed === 0 ? 0 : 1)
