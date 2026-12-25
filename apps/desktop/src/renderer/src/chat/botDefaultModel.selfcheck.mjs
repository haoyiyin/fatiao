#!/usr/bin/env node
// Why: a Bot created with its own `defaultModel` must actually use that model in
// both the hero (NewTaskPage) and composer (ChatComposer), taking precedence over
// the global `lastChatModel` unless the session carries an explicit override.
// Sending with a bot default must not pin it via session/setModelOverride or
// overwrite the global lastChatModel.
//
// Run: node --import tsx apps/desktop/src/renderer/src/chat/botDefaultModel.selfcheck.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import React from 'react'

globalThis.React = React

const HERE = dirname(fileURLToPath(import.meta.url))
const { resolveEffectiveComposerModel } = await import('./ChatComposer.tsx')

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (err) {
    failed++
    console.log(`FAIL  ${name}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

const opts = [
  { value: 'prov::bot-model', providerId: 'prov', modelId: 'bot-model' },
  { value: 'prov::last-model', providerId: 'prov', modelId: 'last-model' },
  { value: 'prov::first-model', providerId: 'prov', modelId: 'first-model' },
]

check('1. bot defaultModel beats lastChatModel when session has no explicit override', () => {
  const res = resolveEffectiveComposerModel({
    sessionModelOverride: null,
    botDefaultModel: { providerId: 'prov', modelId: 'bot-model' },
    lastChatModel: { providerId: 'prov', modelId: 'last-model' },
    options: opts,
  })
  assert.equal(res.source, 'bot-default')
  assert.deepEqual(res.model, { providerId: 'prov', modelId: 'bot-model' })
  assert.equal(res.value, 'prov::bot-model')
})

check('2. explicit per-session modelOverride beats bot defaultModel', () => {
  const res = resolveEffectiveComposerModel({
    sessionModelOverride: { providerId: 'prov', modelId: 'last-model' },
    botDefaultModel: { providerId: 'prov', modelId: 'bot-model' },
    lastChatModel: { providerId: 'prov', modelId: 'last-model' },
    options: opts,
  })
  assert.equal(res.source, 'session')
  assert.deepEqual(res.model, { providerId: 'prov', modelId: 'last-model' })
  assert.equal(res.value, 'prov::last-model')
})

check('3. bot with defaultModel null falls back to lastChatModel', () => {
  const res = resolveEffectiveComposerModel({
    sessionModelOverride: null,
    botDefaultModel: null,
    lastChatModel: { providerId: 'prov', modelId: 'last-model' },
    options: opts,
  })
  assert.equal(res.source, 'last-chat')
  assert.deepEqual(res.model, { providerId: 'prov', modelId: 'last-model' })
  assert.equal(res.value, 'prov::last-model')
})

check('4. unavailable/deleted bot defaultModel falls back lastChatModel then options[0]', () => {
  const toLast = resolveEffectiveComposerModel({
    sessionModelOverride: null,
    botDefaultModel: { providerId: 'prov', modelId: 'deleted-bot' },
    lastChatModel: { providerId: 'prov', modelId: 'last-model' },
    options: opts,
  })
  assert.equal(toLast.source, 'last-chat')
  assert.equal(toLast.value, 'prov::last-model')

  const toFirst = resolveEffectiveComposerModel({
    sessionModelOverride: null,
    botDefaultModel: { providerId: 'prov', modelId: 'deleted-bot' },
    lastChatModel: { providerId: 'prov', modelId: 'deleted-last' },
    options: [opts[2], opts[1]],
  })
  assert.equal(toFirst.source, 'fallback')
  assert.deepEqual(toFirst.model, { providerId: 'prov', modelId: 'first-model' })
  assert.equal(toFirst.value, 'prov::first-model')

  const none = resolveEffectiveComposerModel({
    sessionModelOverride: null,
    botDefaultModel: { providerId: 'prov', modelId: 'deleted-bot' },
    lastChatModel: null,
    options: [],
  })
  assert.equal(none.model, null)
  assert.equal(none.value, undefined)
  assert.equal(none.source, null)
})

const read = (...parts) => readFileSync(join(HERE, ...parts), 'utf8')
const panelSrc = read('ChatPanel.tsx')
const composerSrc = read('ChatComposer.tsx')
const newTaskSrc = read('NewTaskPage.tsx')
const bridgeSrc = read('..', 'hooks', 'useAgentBridge.ts')

check('ChatPanel resolves activeBot.defaultModel and passes botDefaultModel to both composers', () => {
  assert.match(panelSrc, /activeBot\?\.defaultModel\s*\?\?\s*null/)
  assert.match(panelSrc, /<NewTaskPage[^>]*botDefaultModel=\{botDefaultModel\}/)
  assert.match(panelSrc, /<ChatComposer[\s\S]*?botDefaultModel=\{botDefaultModel\}/)
  assert.match(
    panelSrc,
    /activeSession\?\.modelOverride\?\.providerId\s*\?\?\s*botDefaultModel\?\.providerId/,
  )
  assert.match(
    panelSrc,
    /modelOverride\?\.providerId\s*\?\?\s*lastChatModel\?\.providerId\s*\?\?\s*defaultProvider/,
  )
})

check('ChatComposer uses the helper, skips override pinning and sets skipGlobalLastModel on bot default', () => {
  assert.match(composerSrc, /resolveEffectiveComposerModel\(\{[\s\S]*?botDefaultModel/)
  assert.match(composerSrc, /sendResolved\.source === 'bot-default'/)
  assert.match(composerSrc, /skipGlobalLastModel: true/)
})

check('NewTaskPage resolves botDefaultModel precedence and passes skipGlobalLastModel', () => {
  assert.match(newTaskSrc, /resolveEffectiveComposerModel\(\{[\s\S]*?botDefaultModel/)
  assert.match(newTaskSrc, /skipGlobalLastModel: true/)
  assert.match(newTaskSrc, /modelOverride: resolvedFromBotDefault \? null : mo/)
})

check('useAgentBridge respects skipGlobalLastModel before updating global lastChatModel', () => {
  assert.match(
    bridgeSrc,
    /if \(mo\?\.providerId && mo\?\.modelId && !opts\?\.skipGlobalLastModel\)/,
  )
  assert.match(bridgeSrc, /skipGlobalLastModel\?: boolean/)
})

console.log(`\nchat/botDefaultModel.selfcheck: ${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
