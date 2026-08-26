import { capabilityEnabled } from './capabilityRegistry'

export type FactoryNavId = 'knowledge'

export function factoryNavEnabled(dataRoot: string | undefined, id: FactoryNavId): boolean {
  // Only the knowledge factory nav exists, gated by the knowledge capability.
  return id === 'knowledge' && capabilityEnabled(dataRoot, 'knowledge')
}

export function listFactoryNav(dataRoot: string): FactoryNavId[] {
  const out: FactoryNavId[] = []
  if (factoryNavEnabled(dataRoot, 'knowledge')) out.push('knowledge')
  return out
}
