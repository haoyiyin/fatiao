import { z } from 'zod'

export const ApprovalPolicySchema = z.enum(['ask', 'never'])
export type ApprovalPolicy = z.infer<typeof ApprovalPolicySchema>

export const PermissionConfigSchema = z.object({
  approval: ApprovalPolicySchema,
})
export type PermissionConfig = z.infer<typeof PermissionConfigSchema>
