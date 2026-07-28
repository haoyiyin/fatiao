import type { ToolCall } from './types'

export interface Planner {
  plan(goal: string): ToolCall[]
}

/** Fixed multi-step plan for smoke testing. Non-destructive. */
export class MockPlanner implements Planner {
  plan(_goal: string): ToolCall[] {
    return [
      { name: 'mouse.moveTo', args: { x: 10, y: 10 } },
      { name: 'vision.getColor', args: { x: 10, y: 10 } },
    ]
  }
}
