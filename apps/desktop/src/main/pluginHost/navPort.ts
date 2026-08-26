import { portEnabled } from './portRegistry'

export type FactoryNavId = 'knowledge'

export function factoryNavEnabled(dataRoot: string | undefined, id: FactoryNavId): boolean {
  // Only the knowledge factory nav exists, gated by the knowledge runtime port.
  return id === 'knowledge' && portEnabled(dataRoot, 'knowledge')
}

export function listFactoryNav(dataRoot: string): FactoryNavId[] {
  const out: FactoryNavId[] = []
  if (factoryNavEnabled(dataRoot, 'knowledge')) out.push('knowledge')
  return out
}
