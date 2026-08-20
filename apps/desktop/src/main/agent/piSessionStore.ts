import { join } from 'path'

export function resolvePiSessionDir(sessionCwd: string): string {
  return join(sessionCwd, 'pi-sessions')
}
