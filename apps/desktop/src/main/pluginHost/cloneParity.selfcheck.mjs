#!/usr/bin/env node
/**
 * pluginHost/cloneParity selfcheck — run:
 *   node apps/desktop/src/main/pluginHost/cloneParity.selfcheck.mjs
 *
 * Clone-pack parity proof: a user-authored pack (own slug, no fatiao-*
 * privileges) reproduces every factory behavior exposed on the public
 * surfaces. The ONLY asymmetry is slug reservation — a user can never claim a
 * fatiao-* / fatiao. slug, so they cannot overwrite a factory pack. Everything
 * else (capability gate, ports gate, manifest pins, default pins, retrieval
 * tool resolution, seat registration, client.js validation) behaves identically
 * for a non-factory slug.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join as joinPath } from 'node:path'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(
        pathToFileURL(joinPath(process.cwd(), 'packages/shared/src/index.ts')).href,
        context,
      )
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { listPlugins } = await import('../pluginsStore.ts')
const { resolvePromptTemplate } = await import('../agent/systemPrompt.ts')
const { isFactoryPluginId, slugCollides } = await import('../pluginManifest.ts')
const { capabilityEnabled } = await import('./capabilityRegistry.ts')
const { portEnabled } = await import('./portRegistry.ts')
const { pinWanted, defaultPinsFromManifests } = await import('./chromeStore.ts')
const { getPluginToolDef, getPluginToolStage } = await import('../pluginRuntime.ts')
const { V1_PLUGIN_SEATS } = await import('../pluginSeats.ts')
const { validateClientJs } = await import('../validateClientJs.ts')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

// ── clone client.js halves: same seats the factory used, different ids ──
const CLONE_KNOWLEDGE_CLIENT = `return (ctx) => {
  const { slots } = ctx
  slots.register({ name: 'shell.nav.item', id: 'clone-knowledge', order: 10, registrant: 'clone-knowledge', priority: 50 }, () => null)
  slots.register({ name: 'conversation.input.left', id: 'clone-knowledge-at', order: 10, registrant: 'clone-knowledge-at', priority: 50 }, () => null)
}
`
const CLONE_MODELS_CLIENT = `return (ctx) => {
  const { slots } = ctx
  slots.register({ name: 'plugin.config', id: 'clone-models', order: 10, registrant: 'clone-models', priority: 50 }, () => null)
}
`

function seedClonePack(dataRoot, slug, { manifest, clientJs, tools }) {
  const dir = join(dataRoot, 'agent', 'plugins', slug)
  mkdirSync(join(dir, 'ui'), { recursive: true })
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2))
  writeFileSync(join(dir, 'ui', 'client.js'), clientJs)
  if (tools) writeFileSync(join(dir, 'tools.json'), JSON.stringify({ tools }, null, 2))
}

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-cloneparity-'))
try {
  // clone-knowledge: identical shape to fatiao-knowledge (bricks/ports/
  // capabilities/pins/tools.json/retrieval kind) but own slug + different ids.
  seedClonePack(dataRoot, 'clone-knowledge', {
    manifest: {
      id: 'clone-knowledge',
      name: 'Clone Knowledge',
      version: '1.0.0',
      api: 2,
      bricks: ['ui', 'tools'],
      ports: ['knowledge'],
      pins: { 'shell.nav.item': true, 'conversation.input.left': true },
      capabilities: {
        retrieval: true,
        promptAppendix: { template: '{{kbs}}' },
      },
    },
    clientJs: CLONE_KNOWLEDGE_CLIENT,
    tools: [
      {
        name: 'ask',
        description: 'Retrieve-only semantic search over attached knowledge bases.',
        kind: 'retrieval',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string' },
            kbIds: { type: 'array', items: { type: 'string' } },
          },
          required: ['query'],
        },
      },
    ],
  })

  // clone-models: bricks ui, ports ['model'], plugin.config seat.
  seedClonePack(dataRoot, 'clone-models', {
    manifest: {
      id: 'clone-models',
      name: 'Clone Models',
      version: '1.0.0',
      api: 2,
      bricks: ['ui'],
      ports: ['model'],
    },
    clientJs: CLONE_MODELS_CLIENT,
  })

  const rows = listPlugins(dataRoot)
  const bySlug = new Map(rows.map((r) => [r.slug, r]))

  // 1) both load via listPlugins as USER packs (non-factory slug)
  check('clone-knowledge loads via listPlugins', bySlug.has('clone-knowledge'))
  check('clone-models loads via listPlugins', bySlug.has('clone-models'))
  check('clone-knowledge is NOT a factory id (user pack)', !!bySlug.get('clone-knowledge') && !isFactoryPluginId(bySlug.get('clone-knowledge').slug))
  check('clone-models is NOT a factory id (user pack)', !!bySlug.get('clone-models') && !isFactoryPluginId(bySlug.get('clone-models').slug))

  // 2) capability gate (union of enabled packs) works for a user slug
  check('capabilityEnabled(retrieval) true via clone-knowledge', capabilityEnabled(dataRoot, 'retrieval') === true)
  check('capabilityEnabled(promptAppendix) true via clone-knowledge (object cap)', capabilityEnabled(dataRoot, 'promptAppendix') === true)

  // 3) port gate works for a user slug
  check('portEnabled(model) true via clone-models', portEnabled(dataRoot, 'model') === true)
  check('portEnabled(knowledge) true via clone-knowledge', portEnabled(dataRoot, 'knowledge') === true)

  // 4) manifest pins honored for a NON-factory slug
  check('pinWanted clone-knowledge nav true (manifest pin, non-factory)', pinWanted(dataRoot, 'clone-knowledge', 'shell.nav.item') === true)
  check('pinWanted clone-knowledge input.left true (manifest pin, non-factory)', pinWanted(dataRoot, 'clone-knowledge', 'conversation.input.left') === true)
  check('pinWanted clone-knowledge settings.tab false (not declared)', pinWanted(dataRoot, 'clone-knowledge', 'settings.tab') === false)

  // 5) defaultPinsFromManifests aggregates the clone slugs
  const defaults = defaultPinsFromManifests(dataRoot, ['clone-knowledge', 'clone-models'])
  check('defaultPinsFromManifests includes clone-knowledge', !!defaults['clone-knowledge'])
  check('defaultPinsFromManifests clone-knowledge nav+input',
    defaults['clone-knowledge']?.['shell.nav.item'] === true && defaults['clone-knowledge']?.['conversation.input.left'] === true)
  check('defaultPinsFromManifests clone-models absent (no pins)', !('clone-models' in (defaults ?? {})))

  // 6) retrieval tool resolves via getPluginToolDef / getPluginToolStage
  const def = getPluginToolDef(dataRoot, 'plugin.clone-knowledge.ask')
  check('getPluginToolDef resolves plugin.clone-knowledge.ask', !!def && def.name === 'plugin.clone-knowledge.ask')
  check('getPluginToolStage(plugin.clone-knowledge.ask) === 2', getPluginToolStage(dataRoot, 'plugin.clone-knowledge.ask') === 2)
  check('getPluginToolDef unknown tool null', getPluginToolDef(dataRoot, 'plugin.clone-knowledge.nope') === null)

  // 7) seat names registered exist in pluginSeats (same public seats factory used)
  for (const seat of ['shell.nav.item', 'conversation.input.left', 'plugin.config']) {
    check(`seat "${seat}" is a declared plugin seat`, V1_PLUGIN_SEATS.includes(seat))
  }

  // 8) validateClientJs passes the clone client.js halves
  let knowledgeValid = true
  let modelsValid = true
  try {
    validateClientJs(CLONE_KNOWLEDGE_CLIENT)
  } catch (e) {
    knowledgeValid = false
    console.log('  clone knowledge client err', e instanceof Error ? e.message : e)
  }
  try {
    validateClientJs(CLONE_MODELS_CLIENT)
  } catch (e) {
    modelsValid = false
    console.log('  clone models client err', e instanceof Error ? e.message : e)
  }
  check('validateClientJs passes clone-knowledge client.js', knowledgeValid)
  check('validateClientJs passes clone-models client.js', modelsValid)

  // NEGATIVE: slug collision protection is the ONLY asymmetry — a user CANNOT
  // claim a slug that collides with a bundled seed slug / factory pack.
  check('collision: bundled seed slug fatiao-knowledge rejected', slugCollides(dataRoot, 'fatiao-knowledge') === true)
  check('collision: free slug clone-x passes', slugCollides(dataRoot, 'clone-x') === false)
  check('collision: active clone-knowledge rejected', slugCollides(dataRoot, 'clone-knowledge') === true)
  check('collision: active clone-models rejected', slugCollides(dataRoot, 'clone-models') === true)

  // A factory-shaped slug on disk is still a collision — it can never be
  // claimed as a new user pack (seed slug), even though readUserPluginRow
  // itself no longer rejects on prefix reservation.
  const reservedDir = join(dataRoot, 'agent', 'plugins', 'fatiao-knowledge')
  mkdirSync(join(reservedDir, 'ui'), { recursive: true })
  writeFileSync(
    join(reservedDir, 'plugin.json'),
    JSON.stringify({ id: 'fatiao-knowledge', name: 'x', version: '1.0.0', api: 2, bricks: ['ui'] }, null, 2),
  )
  writeFileSync(join(reservedDir, 'ui', 'client.js'), CLONE_MODELS_CLIENT)
  check('factory slug on disk is a seed collision', slugCollides(dataRoot, 'fatiao-knowledge') === true)

  // ── prompt-slot parity: a user pack with capabilities.prompt + the `prompt`
  // option + config.prompt WINS the system-prompt slot via resolvePromptTemplate
  // (slug-sorted first declarer). ──
  seedClonePack(dataRoot, 'clone-prompt', {
    manifest: {
      id: 'clone-prompt',
      name: 'Clone Prompt',
      version: '1.0.0',
      api: 2,
      bricks: ['ui'],
      capabilities: { prompt: true },
    },
    clientJs: CLONE_MODELS_CLIENT,
  })
  writeFileSync(
    join(dataRoot, 'agent', 'plugins', 'clone-prompt', 'options.json'),
    JSON.stringify({ options: [{ key: 'prompt', label: 'P', type: 'string', default: 'DEFAULT-CLONE-PROMPT' }] }, null, 2),
  )
  writeFileSync(
    join(dataRoot, 'agent', 'plugins', 'clone-prompt', 'config.json'),
    JSON.stringify({ prompt: 'CUSTOM-CLONE-TOKEN' }, null, 2),
  )
  const clonePrompt = resolvePromptTemplate(dataRoot, true)
  check('clone-prompt wins prompt slot via resolvePromptTemplate', clonePrompt.includes('CUSTOM-CLONE-TOKEN'))
  check('clone-prompt slot uses config.prompt (no default marker)', !clonePrompt.includes('DEFAULT-CLONE-PROMPT'))

  // NEGATIVE: a pack WITHOUT capabilities.prompt cannot win the slot even if it
  // has options.json prompt default + config.prompt.
  const drNoCap = mkdtempSync(join(tmpdir(), 'fatiao-cloneparity-nocap-'))
  try {
    seedClonePack(drNoCap, 'config-only', {
      manifest: { id: 'config-only', name: 'Config Only', version: '1.0.0', api: 2, bricks: ['ui'] },
      clientJs: CLONE_MODELS_CLIENT,
    })
    writeFileSync(
      join(drNoCap, 'agent', 'plugins', 'config-only', 'options.json'),
      JSON.stringify({ options: [{ key: 'prompt', label: 'P', type: 'string', default: 'DEFAULT-NOCAP-PROMPT' }] }, null, 2),
    )
    writeFileSync(
      join(drNoCap, 'agent', 'plugins', 'config-only', 'config.json'),
      JSON.stringify({ prompt: 'NOCAP-TOKEN' }, null, 2),
    )
    const noCap = resolvePromptTemplate(drNoCap, true)
    check('no-cap pack does NOT win slot despite config.prompt', !noCap.includes('NOCAP-TOKEN'))
  } finally {
    rmSync(drNoCap, { recursive: true, force: true })
  }
} finally {
  rmSync(dataRoot, { recursive: true, force: true })
}

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
