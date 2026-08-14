import { z } from 'zod'

export const SandboxModeSchema = z.enum(['read-only', 'workspace-write', 'danger-full-access'])
export type SandboxMode = z.infer<typeof SandboxModeSchema>

export const ApprovalPolicySchema = z.enum(['ask', 'never'])
export type ApprovalPolicy = z.infer<typeof ApprovalPolicySchema>

export const PermissionConfigSchema = z.object({
  sandbox: SandboxModeSchema,
  approval: ApprovalPolicySchema,
})
export type PermissionConfig = z.infer<typeof PermissionConfigSchema>
