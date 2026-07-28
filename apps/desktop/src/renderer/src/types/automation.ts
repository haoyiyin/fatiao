export interface Automation {
  id: string
  name: string
  goal: string
  scheduleLabel: string
  cronStub?: string
  enabled: boolean
  lastRunAt?: number | null
  createdAt: number
  updatedAt: number
}

export interface AutomationsStore {
  version: 1
  items: Automation[]
}

export const defaultAutomationsStore: AutomationsStore = { version: 1, items: [] }
