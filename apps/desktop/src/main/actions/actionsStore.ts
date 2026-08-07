import { join, basename } from 'path'
import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  rmSync,
  readdirSync,
  statSync,
} from 'fs'
import { z } from 'zod'

// ── Safe ID ──

export function assertSafeActionId(id: string): string {
  if (typeof id !== 'string' || !id || id.length > 128)
    throw new Error('Invalid action id')
  if (id !== basename(id) || /[\\/]/.test(id) || id.includes('..'))
    throw new Error('Invalid action id')
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id))
    throw new Error('Invalid action id')
  return id
}

// ── Zod schema ──

export const ActionStepSchema = z.object({
  toolId: z.string().min(1),
  args: z.record(z.string(), z.unknown()),
})

export type ActionStep = z.infer<typeof ActionStepSchema>

export const ActionSchema = z.object({
  id: z.string().min(1).max(128),
  title: z.string().min(1).max(256),
  description: z.string().max(4096).default(''),
  paramsSchema: z
    .object({})
    .passthrough()
    .optional(),
  steps: z.array(ActionStepSchema).min(1).max(128),
  createdAt: z.number().int().positive().optional(),
  updatedAt: z.number().int().positive().optional(),
})

export type Action = z.infer<typeof ActionSchema>

// ── Circular guard ──

const FORBIDDEN_STEP_TOOL_IDS = new Set(['action.get', 'action.apply', 'action.run'])

function validateNoCircularAction(steps: ActionStep[]): string | null {
  for (const step of steps) {
    if (FORBIDDEN_STEP_TOOL_IDS.has(step.toolId)) {
      return `Step toolId "${step.toolId}" is not allowed inside an action (circular action-in-action)`
    }
  }
  return null
}

// ── State ──

let dataRoot: string | null = null

export function setActionsDataRoot(root: string): void {
  dataRoot = root
}

function ensureDataRoot(): string {
  if (!dataRoot) throw new Error('Actions dataRoot not initialized')
  return dataRoot
}

function actionsDir(): string {
  return join(ensureDataRoot(), 'actions')
}

function filePath(actionId: string): string {
  return join(actionsDir(), assertSafeActionId(actionId), 'action.json')
}

// ── Persistence ──

function ensureActionsDir(): string {
  const dir = actionsDir()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

export function listActions(): Action[] {
  const dir = actionsDir()
  if (!existsSync(dir)) return []

  const items: Action[] = []
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return []
  }

  for (const ent of entries) {
    // Skip non-directory entries
    const entDir = join(dir, ent)
    try {
      if (!statSync(entDir).isDirectory()) continue
    } catch {
      continue
    }
    let safe: string
    try {
      safe = assertSafeActionId(ent)
    } catch {
      continue
    }
    const fp = join(dir, safe, 'action.json')
    try {
      if (!existsSync(fp)) continue
      const raw = readFileSync(fp, 'utf-8')
      const json = JSON.parse(raw)
      const parsed = ActionSchema.safeParse(json)
      if (parsed.success) {
        items.push(parsed.data)
      }
    } catch {
      // skip corrupted
    }
  }

  items.sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0))
  return items
}

export function getAction(id: string): Action | undefined {
  let safe: string
  try {
    safe = assertSafeActionId(id)
  } catch {
    return undefined
  }
  const fp = filePath(safe)
  try {
    if (!existsSync(fp)) return undefined
    const raw = readFileSync(fp, 'utf-8')
    const json = JSON.parse(raw)
    const parsed = ActionSchema.safeParse(json)
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

export function upsertAction(
  partial: Partial<Action> & { id: string },
): Action {
  assertSafeActionId(partial.id)

  const now = Date.now()
  const existing = getAction(partial.id)

  const merged: Action = {
    id: partial.id,
    title: partial.title ?? existing?.title ?? 'Untitled Action',
    description: partial.description ?? existing?.description ?? '',
    paramsSchema: partial.paramsSchema ?? existing?.paramsSchema,
    steps: partial.steps ?? existing?.steps ?? [],
    createdAt: partial.createdAt ?? existing?.createdAt ?? now,
    updatedAt: now,
  }

  // Validate full action
  const parsed = ActionSchema.safeParse(merged)
  if (!parsed.success) {
    const msgs = parsed.error.issues
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join('; ')
    throw new Error(`Invalid action: ${msgs}`)
  }

  // Circular guard
  const circularErr = validateNoCircularAction(merged.steps)
  if (circularErr) throw new Error(circularErr)

  const dir = join(actionsDir(), merged.id)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'action.json'),
    JSON.stringify(merged, null, 2),
    'utf-8',
  )
  return merged
}

export function removeAction(id: string): boolean {
  let safe: string
  try {
    safe = assertSafeActionId(id)
  } catch {
    return false
  }
  const dir = join(actionsDir(), safe)
  if (!existsSync(dir)) return false
  try {
    rmSync(dir, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

// ── ID gen ──

let counter = 0
export function genActionId(): string {
  counter++
  const rnd = Math.floor(Math.random() * 0x100000000)
    .toString(16)
    .padStart(8, '0')
  return `act_${Date.now().toString(36)}_${rnd}_${counter}`
}
