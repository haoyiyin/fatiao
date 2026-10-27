import { join } from 'path'
import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync, renameSync, unlinkSync, statSync } from 'fs'
import { z } from 'zod'

// ── Schema ──

/** Custom model meta — secret-free. apiKey lives in ModelRuntime auth store, never here. */
const CustomModelMetaSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  baseUrl: z.string().refine((v) => /^https?:\/\//.test(v), { message: 'baseUrl must be an http:// or https:// URL' }),
  modelId: z.string().min(1),
  /**
   * `false` = 用户在模型页关掉了这一行：配置、密钥、额度全留，只是不出现在输入框的
   * 模型下拉和自动挑选里。缺失（老数据/新行）= 启用。
   */
  enabled: z.boolean().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  contextWindow: z.number().int().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
})

export type CustomModelMeta = z.infer<typeof CustomModelMetaSchema>

/**
 * Azure OpenAI endpoint settings. SHAPE ONLY on purpose: `endpoint` is a plain
 * string here, because a strict schema would make `MainSettingsSchema.parse()`
 * reject the whole settings.json and reset every unrelated setting (agentSandbox,
 * customModels, …). Semantic validation lives in
 * `src/main/agent/modelCatalog/azureEndpoint.ts`, where a bad host can be reported
 * to the user as a message instead of nuking their file. `endpoint: ''` means
 * "not configured".
 */
const AzureEndpointSchema = z.object({
  endpoint: z.string().default(''),
  deploymentMap: z.string().optional(),
  apiVersion: z.string().optional(),
})

export type AzureEndpointSettings = z.infer<typeof AzureEndpointSchema>

/**
 * A malformed `azureEndpoint` must not cost the user every other setting.
 *
 * `MainSettingsSchema.parse` is all-or-nothing: a hand-edited or partially-written
 * `azureEndpoint` (a number instead of the endpoint string, `null`, an array, a
 * deploymentMap that is a number) made it throw, and `loadFromDisk` fell back to
 * DEFAULT_SETTINGS — measured: customModels 1 → 0 and agentSandbox false → true,
 * i.e. one bad digit silently reset the whole profile and re-enabled the sandbox.
 *
 * Parsing the endpoint separately and downgrading just that field to "unset"
 * keeps the strictness where it matters (the rest of the file still validates)
 * while making a bad endpoint cost only the endpoint.
 */
const AzureEndpointField = z.unknown().transform((v): AzureEndpointSettings | undefined => {
  if (v === undefined || v === null) return undefined
  const parsed = AzureEndpointSchema.safeParse(v)
  return parsed.success ? parsed.data : undefined
})

const MainSettingsSchema = z.object({
  version: z.number().default(2),
  agentSandbox: z.boolean().default(true),
  agentSelfImprove: z.boolean().default(true),
  /** Worker fs write-path jail: true = writes outside sandbox roots throw E_SANDBOX_DENIED. */
  sandboxHardening: z.boolean().default(true),
  llmProvider: z.string().optional(),
  llmModel: z.string().optional(),
  /** Last model used by an agent:run — carried into runs without explicit modelOverride. */
  lastModel: z
    .object({ providerId: z.string().min(1), modelId: z.string().min(1) })
    .nullable()
    .default(null),
  customModels: z.array(CustomModelMetaSchema).default([]),
  /** User-supplied Azure endpoint (no secrets). Absent = not configured. */
  azureEndpoint: AzureEndpointField.optional(),
  /**
   * #165 主动消息 master switch. Default ON (user decision): the judge stays
   * silent unless it has something genuinely worth interrupting for, and two
   * judgment passes are always at least `MIN_JUDGE_GAP_MS` (60 min) apart —
   * state.ts#canSend enforces the gap — so "on" is not the same as "chatty".
   *
   * There is deliberately **no Settings-page toggle**: the control surface is the
   * agent tool `proactive.prefs` (agent/proactive/tool.ts), so the user turns this
   * off by telling the agent ("别老打扰我"). The field stays because the tool
   * writes it and tick.ts reads it.
   *
   * QA-1026 (§5): the old `proactiveDailyMax` per-day ceiling is GONE. It is
   * deliberately not re-added as a passthrough field either — a settings.json
   * written by an older build still loads because zod strips unknown keys on
   * parse (see `loadFromDisk`), so the persisted value is accepted and ignored
   * instead of failing validation and silently resetting the whole profile.
   */
  proactiveEnabled: z.boolean().default(true),
  /**
   * #165 用户对主动消息的自由文本要求（≤500 字符），由 Agent 工具
   * `proactive.prefs` 写入，注入裁判 prompt。用户原话示例：「别在周末打扰我」
   * 「只告诉我 deadline 的事」「少发点，一周一次就够」。
   *
   * 为什么是 setting 而不是 prompt：它是**用户数据**，必须跨会话/跨 run 存活；
   * 裁判每次 tick 都在新进程里读 settings，所以这里就是 SoR。
   */
  proactiveGuidance: z.string().max(500).default(''),
})

export type MainSettings = z.infer<typeof MainSettingsSchema>

// ── Default ──

/** #165 defaults, exported so the agent tool's gate can assert against them. */
export const DEFAULT_PROACTIVE_ENABLED = true

const DEFAULT_SETTINGS: MainSettings = Object.freeze({ version: 2, agentSandbox: true, agentSelfImprove: true, sandboxHardening: true, customModels: [], lastModel: null, proactiveEnabled: DEFAULT_PROACTIVE_ENABLED, proactiveGuidance: '' })

// ── Internal state ──

let dataRoot: string | null = null
let cache: MainSettings | null = null
/** mtime of the settings.json the in-memory cache was built from (-1 = absent). */
let cacheMtimeMs = -1

// ── Lifecycle ──

export function setSettingsDataRoot(root: string): void {
  dataRoot = root
  cache = null // invalidate on re-init
  cacheMtimeMs = -1
}

export function getDataRoot(): string | null {
  return dataRoot
}

// ── Helpers ──

function ensureDataRoot(): string {
  if (!dataRoot) throw new Error('Settings dataRoot not initialized')
  return dataRoot
}

function filePath(): string {
  return join(ensureDataRoot(), 'settings.json')
}

function loadFromDisk(): MainSettings {
  const fp = filePath()
  try {
    if (!existsSync(fp)) return DEFAULT_SETTINGS
    const raw = readFileSync(fp, 'utf-8')
    const json = JSON.parse(raw)
    // v1 → v2 additive migration: pre-v2/versionless files get version 2. Unknown future keys are dropped by zod (N-1 safe).
    // This is also the back-compat path for the removed `proactiveDailyMax` (QA-1026 §5):
    // an old settings.json carrying it must LOAD (parse succeeds, key stripped) and the
    // value must stay ignored — never resurrect the field, never fail the whole file.
    const legacy = json == null || json.version == null || json.version < 2
    const migrated = legacy ? { ...(json ?? {}), version: 2 } : json

    return MainSettingsSchema.parse(migrated) as MainSettings
  } catch {
    // Preserve the corrupt/unsupported file so a later setMainSettings save
    // never silently overwrites user data with the default fallback.
    try {
      const fp = filePath()
      if (existsSync(fp)) copyFileSync(fp, `${fp}.bak`)
    } catch { /* best-effort backup */ }
    return DEFAULT_SETTINGS
  }
}

/** crash-atomic: unique same-dir tmp + bounded retry for Windows reader locks. */
let atomicWriteCounter = 0
const RENAME_BACKOFF_MS = [5, 10, 20, 40]

export function atomicWriteFileSync(
  target: string,
  data: string,
  deps: { rename?: typeof renameSync; unlink?: typeof unlinkSync; sleep?: (ms: number) => void } = {},
): void {
  const tmp = `${target}.tmp-${process.pid}-${++atomicWriteCounter}`
  const commit = deps.rename ?? renameSync
  const remove = deps.unlink ?? unlinkSync
  writeFileSync(tmp, data, 'utf-8')
  try {
    for (let attempt = 0; ; attempt += 1) {
      try {
        commit(tmp, target)
        return
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        const delay = RENAME_BACKOFF_MS[attempt]
        if ((code !== 'EPERM' && code !== 'EBUSY') || delay === undefined) throw error
        if (deps.sleep) deps.sleep(delay)
        else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay)
      }
    }
  } catch (error) {
    try { remove(tmp) } catch { /* best-effort cleanup */ }
    throw error
  }
}

function saveToDisk(settings: MainSettings): void {
  const root = ensureDataRoot()
  if (!existsSync(root)) mkdirSync(root, { recursive: true })
  atomicWriteFileSync(filePath(), JSON.stringify(settings, null, 2))
}

// ── Public API ──

export function getMainSettings(): MainSettings {
  // settings.json has more than one writer: this module AND pack backends that
  // own their own store (the models pack writes customModels[] directly). Re-read
  // when the file changed on disk, otherwise a later setMainSettings would merge
  // over a stale snapshot and silently resurrect / clobber the pack's write.
  const mtime = settingsFileMtimeMs()
  if (!cache || mtime !== cacheMtimeMs) {
    cache = loadFromDisk()
    cacheMtimeMs = mtime
  }
  return cache
}

/** mtime of settings.json, or -1 when it does not exist yet. */
function settingsFileMtimeMs(): number {
  try {
    return statSync(filePath()).mtimeMs
  } catch {
    return -1
  }
}

export function setMainSettings(partial: {
  agentSandbox?: boolean
  sandboxHardening?: boolean
  llmProvider?: string
  llmModel?: string
  lastModel?: { providerId: string; modelId: string } | null
  customModels?: CustomModelMeta[]
  azureEndpoint?: AzureEndpointSettings
  proactiveEnabled?: boolean
  proactiveGuidance?: string
}): MainSettings {
  const current = getMainSettings()
  // Zod strips unknown keys on load; spreading a partial update is enough.
  const merged: MainSettings = { ...current, ...partial }
  saveToDisk(merged)
  cache = merged
  cacheMtimeMs = settingsFileMtimeMs()
  return merged
}
