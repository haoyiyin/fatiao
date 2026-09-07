import type { z } from 'zod'

export interface ObservationOk {
  ok: true
  value?: unknown
}

export interface ObservationErr {
  ok: false
  message: string
  fatiaoCode?: string
}

export type Observation = ObservationOk | ObservationErr

export interface ToolDef {
  name: string
  description: string
  schema: z.ZodType<unknown>
  fn: (args: unknown) => unknown
  /** Per-tool bridge timeout override in ms; worker uses this when present, else 120s default. */
  timeoutMs?: number
}
