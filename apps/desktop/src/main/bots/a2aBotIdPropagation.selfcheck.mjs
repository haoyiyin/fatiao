// apps/desktop/src/main/bots/a2aBotIdPropagation.selfcheck.mjs
// #286 — validate bot identity isolation on existing partial diff.
//
// run: node --import tsx apps/desktop/src/main/bots/a2aBotIdPropagation.selfcheck.mjs
//
// Positive target A vs target B and negative swapped-IDs control.

import { strict as assert } from 'node:assert'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'fs'
import { tmpdir } from 'os'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(__dirname, '..', '..')

let passed = 0
let failed = 0

function pass() { passed++ }
function fail(msg) {
  console.error('FAIL:', msg)
  failed++
}

const tmpBase = mkdtempSync(join(tmpdir(), 'fatiao-botid-propagation-'))
console.log('tmp:', tmpBase)

try {
  // ── Test fixture: two bots with different identities ───────────────

  const dataRoot = join(tmpBase, 'data')
  const botsDir = join(dataRoot, 'bots')
  mkdirSync(botsDir, { recursive: true })

  const botA = {
    id: 'target-a',
    name: 'Target A',
    soul: 'You are Target A persona.',
    defaultModel: { providerId: 'deepseek', modelId: 'deepseek-chat' },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }

  const botB = {
    id: 'target-b',
    name: 'Target B',
    soul: 'You are Target B persona.',
    defaultModel: { providerId: 'custom-llm', modelId: 'custom-model-v2' },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }

  const botsStore = { bots: [botA, botB] }
  writeFileSync(join(botsDir, 'bots.json'), JSON.stringify(botsStore, null, 2))

  // ── Import helpers ────────────────────────────────────────────────

  const { getBot } = await import('../bots/store.js')
  const { resolveBotContext, buildSystemPrompt } = await import('../agent/systemPrompt.js')
  const { resolveLlmConfig } = await import('../agent/llmConfig.js')
  const { computeWorkerIdentity } = await import('../agent/sandbox/workerHost.js')
  const { computePromptInputsFingerprint } = await import('../agent/residentSessions.js')
  const { DEFAULT_BOT_ID } = await import('../bots/types.js')

  // ── Test 1: resolveBotContext returns correct bot identity ─────────

  {
    const ctxA = resolveBotContext(dataRoot, 'target-a')
    const ctxB = resolveBotContext(dataRoot, 'target-b')

    if (ctxA.includes('Target A') && ctxA.includes('Target A persona')) {
      pass('resolveBotContext: botA identity present')
    } else {
      fail('resolveBotContext: botA identity missing')
    }

    if (ctxB.includes('Target B') && ctxB.includes('Target B persona')) {
      pass('resolveBotContext: botB identity present')
    } else {
      fail('resolveBotContext: botB identity missing')
    }

    if (!ctxA.includes('- id: target-b') && !ctxB.includes('- id: target-a')) {
      pass('resolveBotContext: no cross-contamination')
    } else {
      console.error('DEBUG ctxA:', JSON.stringify(ctxA));
      console.error('DEBUG ctxB:', JSON.stringify(ctxB));
      fail('resolveBotContext: cross-contamination detected')
    }
  }

  // ── Test 2: buildSystemPrompt includes bot context when botId provided ─

  {
    const promptA = buildSystemPrompt(undefined, [], dataRoot, {}, 'target-a')
    const promptB = buildSystemPrompt(undefined, [], dataRoot, {}, 'target-b')

    if (promptA.includes('# Bot Identity') && promptA.includes('- id: target-a')) {
      pass('buildSystemPrompt: botA context included')
    } else {
      fail('buildSystemPrompt: botA context missing')
    }

    if (promptB.includes('# Bot Identity') && promptB.includes('- id: target-b')) {
      pass('buildSystemPrompt: botB context included')
    } else {
      fail('buildSystemPrompt: botB context missing')
    }

    // Exact field check: promptA must contain target-a's id/name/soul fields
    // and MUST NOT contain target-b's id/name/soul fields
    const hasCorrectFieldsA = promptA.includes('- id: target-a') && promptA.includes('Target A') && promptA.includes('Target A persona')
    const hasWrongFieldsA = promptA.includes('- id: target-b') || promptA.includes('Target B persona')
    const hasCorrectFieldsB = promptB.includes('- id: target-b') && promptB.includes('Target B') && promptB.includes('Target B persona')
    const hasWrongFieldsB = promptB.includes('- id: target-a') || promptB.includes('Target A persona')

    if (hasCorrectFieldsA && !hasWrongFieldsA) {
      pass('buildSystemPrompt: botA context correct')
    } else {
      fail(`buildSystemPrompt: botA context wrong (correct=${hasCorrectFieldsA}, wrong=${hasWrongFieldsA})`)
    }

    if (hasCorrectFieldsB && !hasWrongFieldsB) {
      pass('buildSystemPrompt: botB context correct')
    } else {
      fail(`buildSystemPrompt: botB context wrong (correct=${hasCorrectFieldsB}, wrong=${hasWrongFieldsB})`)
    }
  }

  // ── Test 3: resolveLlmConfig uses bot defaultModel when no override ─

  {
    const cfgA = resolveLlmConfig({ dataRoot, botId: 'target-a' })
    const cfgB = resolveLlmConfig({ dataRoot, botId: 'target-b' })

    if (cfgA.provider === 'deepseek' && cfgA.model === 'deepseek-chat') {
      pass('resolveLlmConfig: botA defaultModel applied')
    } else {
      fail(`resolveLlmConfig: botA defaultModel not applied (got ${cfgA.provider}/${cfgA.model})`)
    }

    if (cfgB.provider === 'custom-llm' && cfgB.model === 'custom-model-v2') {
      pass('resolveLlmConfig: botB defaultModel applied')
    } else {
      fail(`resolveLlmConfig: botB defaultModel not applied (got ${cfgB.provider}/${cfgB.model})`)
    }

    // Override should win over bot defaultModel
    const cfgOverride = resolveLlmConfig({
      dataRoot,
      botId: 'target-a',
      override: { providerId: 'env-provider', modelId: 'env-model' }
    })

    if (cfgOverride.provider === 'env-provider' && cfgOverride.model === 'env-model') {
      pass('resolveLlmConfig: override wins over bot defaultModel')
    } else {
      fail('resolveLlmConfig: override did not win')
    }
  }

  // ── Test 4: computeWorkerIdentity includes botId in hash ───────────

  {
    const identityA = await computeWorkerIdentity(dataRoot, {
      kbs: [],
      skillPaths: [],
      botId: 'target-a'
    })

    const identityB = await computeWorkerIdentity(dataRoot, {
      kbs: [],
      skillPaths: [],
      botId: 'target-b'
    })

    const parsedA = JSON.parse(identityA)
    const parsedB = JSON.parse(identityB)

    if (parsedA.botId === 'target-a') {
      pass('computeWorkerIdentity: botA id in hash')
    } else {
      fail('computeWorkerIdentity: botA id missing from hash')
    }

    if (parsedB.botId === 'target-b') {
      pass('computeWorkerIdentity: botB id in hash')
    } else {
      fail('computeWorkerIdentity: botB id missing from hash')
    }

    if (identityA !== identityB) {
      pass('computeWorkerIdentity: different botIds produce different hashes')
    } else {
      fail('computeWorkerIdentity: same hash for different botIds')
    }
  }

  // ── Test 5: computePromptInputsFingerprint includes botId ──────────

  {
    const fpA = computePromptInputsFingerprint({
      skillPaths: [],
      kbs: [],
      botId: 'target-a'
    })

    const fpB = computePromptInputsFingerprint({
      skillPaths: [],
      kbs: [],
      botId: 'target-b'
    })

    if (fpA.includes('target-a') && fpB.includes('target-b')) {
      pass('computePromptInputsFingerprint: botId in fingerprint')
    } else {
      fail('computePromptInputsFingerprint: botId missing from fingerprint')
    }

    if (fpA !== fpB) {
      pass('computePromptInputsFingerprint: different botIds produce different fingerprints')
    } else {
      fail('computePromptInputsFingerprint: same fingerprint for different botIds')
    }
  }

  // ── Test 6: backward compatibility — callers without botId use default ─

  {
    const cfgDefault = resolveLlmConfig({ dataRoot })
    const ctxDefault = resolveBotContext(dataRoot)
    const promptDefault = buildSystemPrompt(undefined, [], dataRoot, {})

    if (cfgDefault.provider === '' && cfgDefault.model === '') {
      pass('resolveLlmConfig: no botId → empty config (caller must validate)')
    } else {
      fail('resolveLlmConfig: unexpected behavior without botId')
    }

    if (ctxDefault === '') {
      pass('resolveBotContext: no botId → empty context')
    } else {
      fail('resolveBotContext: non-empty context without botId')
    }

    if (!promptDefault.includes('# Target Bot Identity')) {
      pass('buildSystemPrompt: no botId → no bot context section')
    } else {
      fail('buildSystemPrompt: bot context present without botId')
    }
  }

  // ── Test 7: negative control — swapped IDs should NOT match ────────

  {
    const wrongCtx = resolveBotContext(dataRoot, 'wrong-id')
    const realCtx = resolveBotContext(dataRoot, 'target-a')

    if (wrongCtx === '' && realCtx.includes('Target A')) {
      pass('negative control: unknown botId returns empty context')
    } else {
      fail('negative control: unknown botId should return empty context')
    }
  }

  // ── Source guards ──────────────────────────────────────────────────

  const agentIpcCode = readFileSync(join(__dirname, '../agentIpc.ts'), 'utf8')
  const workerHostCode = readFileSync(join(__dirname, '../agent/sandbox/workerHost.ts'), 'utf8')
  const a2aCode = readFileSync(join(__dirname, '../bots/a2a.ts'), 'utf8')

  // (a) agentIpc.ts imports from './bots/store' (not '../bots/store')
  if (/import.*['"]\.\/bots\/store['"]/.test(agentIpcCode)) {
    pass('agentIpc: correct relative import for bots/store')
  } else {
    fail('agentIpc: bots/store import path incorrect')
  }

  // (a) setMainSettings({ lastModel: ... }) guarded by callerSlug !== A2A_CALLER_SLUG
  if (/setMainSettings\(\{[^}]*lastModel/.test(agentIpcCode) && /callerSlug !== A2A_CALLER_SLUG/.test(agentIpcCode)) {
    pass('agentIpc: setMainSettings(lastModel) guarded by callerSlug check')
  } else {
    fail('agentIpc: setMainSettings(lastModel) missing callerSlug guard')
  }

  // (a) warmupPool receives resolved warmupBotId
  if (/warmupPool\([^)]*botId:\s*warmupBotId/.test(agentIpcCode)) {
    pass('agentIpc: warmupPool receives resolved warmupBotId')
  } else {
    fail('agentIpc: warmupPool does not receive warmupBotId')
  }

  // (b) workerHost.ts passes botId: opts.botId to resolveLlmConfig
  if (/resolveLlmConfig\([^)]*botId:\s*opts\.botId/.test(workerHostCode)) {
    pass('workerHost: resolveLlmConfig receives botId from opts')
  } else {
    fail('workerHost: resolveLlmConfig missing botId from opts')
  }

  // (c) a2a.ts frames caller/target in defaultA2aRunTarget and logs target botId + sessionId
  if (/defaultA2aRunTarget/.test(a2aCode) && /console\.log.*\[a2a\].*botId.*sessionId/.test(a2aCode)) {
    pass('a2a: defaultA2aRunTarget logs target botId and sessionId')
  } else {
    fail('a2a: defaultA2aRunTarget missing target logging')
  }

  // ── Summary ───────────────────────────────────────────────────────

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed > 0 ? 1 : 0)

} finally {
  if (existsSync(tmpBase)) {
    rmSync(tmpBase, { recursive: true, force: true })
  }
}
