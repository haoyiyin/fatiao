#!/usr/bin/env node
/**
 * toolTypebox selfcheck — run:
 *   node --import tsx apps/desktop/src/main/agent/toolTypebox.selfcheck.mjs
 *
 * Why this gate exists (issue #138): Zod v4's `z.toJSONSchema` defaults to
 * `io: 'output'`, which puts every `.default(...)` / `.optional().default(...)`
 * field into JSON Schema `required`. Models then see `desktop_use.amount`,
 * `web_fetch.timeoutMs`, and 14 adapter fields as mandatory even though Zod
 * fills them at parse time, causing real validation failures. The gate pins
 * `{ io: 'input' }`, verifies default/bounds/description metadata survives,
 * checks the MCP `.meta(rawJsonSchema)` passthrough stays lossless, and runs
 * every plain-node-registrable host tool through `parametersForRegistry()`.
 *
 * Plain-node gate: no Electron app or window is booted; all imported
 * registration modules are the host's core/tool modules that load without an
 * Electron app. (tsx is needed to resolve upstream `.js` specifiers to `.ts`.)
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { installTsHooks } from '../../../scripts/selfcheckHarness.mjs'

installTsHooks()

const {
  getTool,
  listToolDefs,
  register,
  unregister,
} = await import('../tools/registry.ts')
const {
  clearParametersCache,
  parametersForApiName,
  parametersForRegistry,
} = await import('./toolTypebox.ts')

const root = mkdtempSync(join(tmpdir(), 'fatiao-tooltypebox-'))
process.env.FATIAO_DATA_ROOT = root

let passed = 0
let failed = 0

function check(name, cond, detail) {
  if (cond) {
    passed++
    console.log(`PASS  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

function detailOf(error) {
  if (error instanceof Error) return error.stack ?? error.message
  return String(error)
}

const WRAPPER_TYPES = new Set(['optional', 'default', 'prefault'])

function shapeOf(schema) {
  const def = schema?._zod?.def
  if (!def || def.type !== 'object') return undefined
  return typeof def.shape === 'function' ? def.shape() : def.shape
}

function unwrapType(schema) {
  const def = schema?._zod?.def
  if (!def) return undefined
  if (WRAPPER_TYPES.has(def.type)) return unwrapType(def.innerType)
  if (def.type === 'nullable' || def.type === 'readonly') return unwrapType(def.innerType)
  return def.type
}

/**
 * Walk a Zod schema alongside its emitted JSON Schema, returning object fields
 * whose Zod wrapper allows omission but that still landed in `required`, plus
 * defaulted fields whose emitted property lost `default`. Nested objects inside
 * properties/items are covered; unmodelled unions are harmlessly skipped.
 */
function inspectObjectSchema(schema, params, path = '', out = { required: [], missingDefault: [] }) {
  const def = schema?._zod?.def
  if (!def) return out

  if (WRAPPER_TYPES.has(def.type)) {
    return inspectObjectSchema(def.innerType, params, path, out)
  }
  if (def.type === 'nullable' || def.type === 'readonly') {
    return inspectObjectSchema(def.innerType, params, path, out)
  }
  if (def.type === 'array') {
    const itemParams = params && typeof params === 'object' ? params.items : undefined
    if (itemParams) inspectObjectSchema(def.element, itemParams, `${path}[].`, out)
    return out
  }
  if (def.type !== 'object') return out

  const shape = shapeOf(schema)
  if (!shape || typeof shape !== 'object') return out
  const properties =
    params && typeof params === 'object' && params.properties && typeof params.properties === 'object'
      ? params.properties
      : {}
  const required = params && Array.isArray(params.required) ? params.required : []

  for (const [key, field] of Object.entries(shape)) {
    const fieldDef = field?._zod?.def
    const fieldType = fieldDef?.type
    const fieldPath = `${path}${key}`
    if (WRAPPER_TYPES.has(fieldType) && required.includes(key)) {
      out.required.push(`${fieldPath} (${fieldType})`)
    }
    const propSchema = properties[key]
    if (fieldType === 'default' && propSchema && typeof propSchema === 'object' && !('default' in propSchema)) {
      out.missingDefault.push(fieldPath)
    }
    if (propSchema && typeof propSchema === 'object') {
      inspectObjectSchema(field, propSchema, `${fieldPath}.`, out)
    }
  }
  return out
}

async function run() {
  // ── Register every host tool module importable in plain node ──────────────
  const adapters = await import('../tools/adapters.ts')
  const desktopTools = await import('../tools/desktopTools.ts')
  const fileSearch = await import('../tools/fileSearch.ts')
  const vaultTools = await import('../tools/vaultTools.ts')
  const browserTools = await import('../tools/browserTools.ts')
  const chatReactionTools = await import('../tools/chatReactionTools.ts')
  const artifactImportTools = await import('../tools/artifactImportTools.ts')
  const automationTools = await import('../automation/tools.ts')
  const a2aTools = await import('../bots/a2a.ts')
  const botTools = await import('../bots/botTools.ts')
  const channelTools = await import('../bots/channels/agentBridge.ts')
  const customModelTools = await import('./customModels/tools.ts')

  const loaders = [
    ['adapters/registerCoreTools (incl. web.fetch, skill, plugin)', () => adapters.registerCoreTools(() => null)],
    ['desktopTools', () => desktopTools.registerDesktopTools()],
    ['fileSearch', () => fileSearch.registerFileSearchTools()],
    ['vaultTools', () => vaultTools.registerVaultTools()],
    ['browserTools', () => browserTools.registerBrowserTools()],
    ['chatReactionTools', () => chatReactionTools.registerChatReactionTools()],
    ['artifactImportTools', () => artifactImportTools.registerArtifactImportTools()],
    ['automationTools', () => automationTools.registerAutomationTools()],
    ['a2aTools', () => a2aTools.registerA2aTools()],
    ['botTools', () => botTools.registerBotTools()],
    ['channelTools', () => channelTools.registerChannelTools()],
    ['customModelTools', () => customModelTools.registerCustomModelTools()],
  ]

  for (const [label, load] of loaders) {
    const before = listToolDefs().length
    let error
    try {
      load()
    } catch (e) {
      error = e
    }
    const added = listToolDefs().length - before
    check(
      `registers host tools: ${label}`,
      !error && added > 0,
      error ? detailOf(error) : `registered ${added}`,
    )
  }

  // ── desktop.use: required omits amount while metadata survives ────────────
  const desktop = parametersForRegistry('desktop.use')
  const desktopByApi = parametersForApiName('desktop_use')
  check('desktop.use is registered', desktop !== undefined)
  check('parametersForApiName(desktop_use) matches desktop.use', isDeepStrictEqual(desktopByApi, desktop))
  check('desktop.use required is exactly ["action"]', isDeepStrictEqual(desktop.required, ['action']), JSON.stringify(desktop.required))
  check('desktop.use does not require amount', !(desktop.required ?? []).includes('amount'))
  const amount = desktop.properties?.amount
  check('desktop.use properties.amount exists', amount !== undefined)
  check('desktop.use amount preserves default: 3', amount?.default === 3, JSON.stringify(amount))
  check('desktop.use amount preserves type: integer', amount?.type === 'integer', JSON.stringify(amount))
  check('desktop.use amount preserves minimum: -20', amount?.minimum === -20, JSON.stringify(amount))
  check('desktop.use amount preserves maximum: 20', amount?.maximum === 20, JSON.stringify(amount))

  // ── web.fetch: timeoutMs is optional in the model schema ──────────────────
  const web = parametersForRegistry('web.fetch')
  check('web.fetch is registered', web !== undefined)
  check('web.fetch required is exactly ["url"]', isDeepStrictEqual(web.required, ['url']), JSON.stringify(web.required))
  check('web.fetch does not require timeoutMs', !(web.required ?? []).includes('timeoutMs'))
  const timeout = web.properties?.timeoutMs
  check('web.fetch properties.timeoutMs exists', timeout !== undefined)
  check('web.fetch timeoutMs preserves default: 30000', timeout?.default === 30000, JSON.stringify(timeout))
  check('web.fetch timeoutMs preserves type: integer', timeout?.type === 'integer', JSON.stringify(timeout))
  check('web.fetch timeoutMs preserves minimum: 1000', timeout?.minimum === 1000, JSON.stringify(timeout))
  check('web.fetch timeoutMs preserves maximum: 30000', timeout?.maximum === 30000, JSON.stringify(timeout))
  check(
    'web.fetch timeoutMs preserves description',
    typeof timeout?.description === 'string' && timeout.description.includes('timeout'),
    JSON.stringify(timeout),
  )

  // ── Every registered tool converts and no optional/default field is required ──
  const defs = listToolDefs()
  check('host tool registry is populated', defs.length >= 50, `got ${defs.length}`)
  const missingToolNames = ['desktop.use', 'web.fetch', 'browser.open', 'file.search', 'vault.list']
    .filter((name) => !getTool(name))
  check('expected representative tools are registered', missingToolNames.length === 0, missingToolNames.join(', '))

  const schemaFailures = []
  const wrapperFailures = []
  const missingDefaultFailures = []
  for (const def of defs) {
    let params
    try {
      params = parametersForRegistry(def.name)
    } catch (e) {
      schemaFailures.push(`${def.name}: ${detailOf(e)}`)
      continue
    }
    if (!params || params.type !== 'object') {
      schemaFailures.push(`${def.name}: emitted schema type=${JSON.stringify(params?.type)}`)
      continue
    }
    const inspected = inspectObjectSchema(def.schema, params)
    for (const item of inspected.required) wrapperFailures.push(`${def.name}: ${item}`)
    for (const item of inspected.missingDefault) missingDefaultFailures.push(`${def.name}.${item}`)
  }
  check(
    `parametersForRegistry succeeds as object schema for every registered tool (${defs.length})`,
    schemaFailures.length === 0,
    schemaFailures.slice(0, 10).join('; '),
  )
  check(
    'no ZodOptional/ZodDefault object field appears in required',
    wrapperFailures.length === 0,
    wrapperFailures.slice(0, 10).join('; '),
  )
  check(
    'every defaulted field preserves its JSON Schema default metadata',
    missingDefaultFailures.length === 0,
    missingDefaultFailures.slice(0, 10).join('; '),
  )

  // ── MCP passthrough schema stays verbatim under { io: 'input' } ───────────
  const rawJsonSchema = {
    type: 'object',
    properties: {
      message: { type: 'string' },
      mode: { enum: ['fast', 'slow'] },
      count: { type: 'integer', minimum: 0, maximum: 10 },
      target: {
        oneOf: [
          { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
          { type: 'object', properties: { url: { type: 'string' } }, required: ['url'], additionalProperties: false },
        ],
      },
      tags: { type: 'array', items: { type: 'string' }, uniqueItems: true, minItems: 1 },
    },
    required: ['message', 'mode', 'target'],
    additionalProperties: false,
  }
  // Mirrors mcp/host.ts jsonSchemaToZod(): z.any().meta(schema).superRefine(...)
  const mcpStyleSchema = z
    .any()
    .meta(rawJsonSchema)
    .superRefine((_value, _ctx) => {})
  const { $schema: _mcpSchemaNoise, ...directMcpParams } = z.toJSONSchema(mcpStyleSchema, { io: 'input' })
  check(
    'MCP-style z.any().meta(raw).superRefine serializes verbatim under io:input',
    isDeepStrictEqual(directMcpParams, rawJsonSchema),
    JSON.stringify(directMcpParams),
  )

  const MCP_TEST_NAME = 'mcp__selfcheck__passthrough'
  clearParametersCache()
  register({
    name: MCP_TEST_NAME,
    description: 'MCP passthrough schema selfcheck fixture',
    schema: mcpStyleSchema,
    fn: () => ({ ok: true }),
  })
  try {
    const viaRegistry = parametersForRegistry(MCP_TEST_NAME)
    check(
      'parametersForRegistry preserves MCP properties/required/additionalProperties',
      isDeepStrictEqual(viaRegistry.properties, rawJsonSchema.properties) &&
        isDeepStrictEqual(viaRegistry.required, rawJsonSchema.required) &&
        viaRegistry.additionalProperties === rawJsonSchema.additionalProperties &&
        isDeepStrictEqual(viaRegistry, rawJsonSchema),
      JSON.stringify(viaRegistry),
    )
  } finally {
    unregister(MCP_TEST_NAME)
    clearParametersCache()
  }

  // ── Runtime validation agrees with emitted required + fills default ───────
  const desktopDef = getTool('desktop.use')
  const amountlessInput = { action: 'fill_credential', credentialId: 'cred-1', submit: true }
  const emittedRequired = Array.isArray(desktop.required) ? desktop.required : []
  const missingEmittedRequired = emittedRequired.filter(
    (key) => !Object.prototype.hasOwnProperty.call(amountlessInput, key),
  )
  check(
    'amount-less desktop.use input satisfies every emitted required field',
    missingEmittedRequired.length === 0,
    missingEmittedRequired.join(', '),
  )
  const parsed = desktopDef.schema.safeParse(amountlessInput)
  check('desktop.use Zod validation accepts amount-less input', parsed.success === true, parsed.success ? '' : JSON.stringify(parsed.error.issues))
  check(
    'desktop.use Zod parse fills default amount: 3',
    parsed.success && parsed.data.amount === 3,
    parsed.success ? JSON.stringify(parsed.data) : '',
  )
  const missingAction = desktopDef.schema.safeParse({ credentialId: 'cred-1', submit: true })
  check('desktop.use Zod validation still rejects missing emitted-required action', missingAction.success === false)
  const explicitAmount = desktopDef.schema.safeParse({ action: 'scroll', amount: 7 })
  check(
    'desktop.use Zod validation preserves an explicit amount',
    explicitAmount.success && explicitAmount.data.amount === 7,
    explicitAmount.success ? JSON.stringify(explicitAmount.data) : '',
  )
}

try {
  await run()
} finally {
  clearParametersCache()
  rmSync(root, { recursive: true, force: true })
}

if (failed > 0) {
  console.log(`\n${failed} failed, ${passed} passed`)
  process.exit(1)
}
console.log(`\nPASSED (${passed} assertions)`)
