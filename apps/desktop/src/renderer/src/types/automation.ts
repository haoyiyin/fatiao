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
  | { kind: 'daily'; dailyAt: string; timeZone?: string } // HH:mm, optional IANA
  | { kind: 'once'; at: string; timeZone?: string } // ISO-8601 instant or YYYY-MM-DDTHH:mm wall clock
  | { kind: 'weekly'; days: number[]; at: string; timeZone?: string } // days: 0=Sun..6=Sat, HH:mm

export interface AutomationsStore {
  version: 1
  items: Automation[]
}

export const defaultAutomationsStore: AutomationsStore = { version: 1, items: [] }
