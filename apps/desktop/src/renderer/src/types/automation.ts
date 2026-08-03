export interface Automation {
  id: string
  name: string
  workflowId: string
  enabled: boolean
  schedule: AutomationSchedule
  maxRuns?: number | null
  runCount: number
  lastRunAt?: number | null
  lastStatus?: 'ok' | 'fail' | 'cancelled' | null
  notes?: string
  createdAt: number
  updatedAt: number
  workflowSnapshotPath?: string | null
  sourceSessionId?: string | null
}

export type AutomationSchedule =
  | { kind: 'interval'; intervalMs: number }
  | { kind: 'daily'; dailyAt: string }

export interface AutomationsStore {
  version: 1
  items: Automation[]
}

export const defaultAutomationsStore: AutomationsStore = { version: 1, items: [] }
