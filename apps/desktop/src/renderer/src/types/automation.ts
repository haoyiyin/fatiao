export interface AutomationRun {
  sessionId: string
  at: number
  status: 'ok' | 'fail' | 'cancelled' | 'running'
}

export interface Automation {
  id: string
  name: string
  goal: string
  skillSlug?: string | null
  enabled: boolean
  schedule: AutomationSchedule
  maxRuns?: number | null
  runCount: number
  lastRunAt?: number | null
  lastStatus?: 'ok' | 'fail' | 'cancelled' | null
  notes?: string
  createdAt: number
  updatedAt: number
  sessionId?: string | null
  /** Per-fire sessions; newest at end */
  runs?: AutomationRun[]
}

export type AutomationSchedule =
  | { kind: 'interval'; intervalMs: number }
  | { kind: 'daily'; dailyAt: string; timeZone?: string }
  | { kind: 'once'; at: string; timeZone?: string }
  | { kind: 'weekly'; days: number[]; at: string; timeZone?: string }
