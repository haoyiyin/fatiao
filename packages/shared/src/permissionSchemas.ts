import { z } from 'zod'

/**
 * Run-permission mode (composer selector, per session):
 *   - 'auto' (default): the auto-approval gate reviews tool calls before they run
 *     (read-only tools by code, workspace writes by code, everything else by one
 *     single-shot LLM verdict).
 *   - 'skip' (全开 / yolo): the gate is bypassed entirely — no verdicts, no model
 *     calls, no denies. Equivalent to Claude Code's `bypassPermissions` /
 *     Codex's full-access + `approval_policy = "never"`.
 */
export const PermissionConfigSchema = z.object({
  approvals: z.enum(['auto', 'skip']),
})
export type PermissionConfig = z.infer<typeof PermissionConfigSchema>

export const DEFAULT_PERMISSION: PermissionConfig = Object.freeze({ approvals: 'auto' })
