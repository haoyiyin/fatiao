import { listPlugins } from '../pluginsStore'

export type FactoryNavId = 'knowledge'

export function factoryNavEnabled(dataRoot: string | undefined, id: FactoryNavId): boolean {
  if (!dataRoot) return true
  // Only the knowledge factory nav exists, gated by the fatiao-knowledge disk pack.
  return id === 'knowledge' && listPlugins(dataRoot).some((r) => r.slug === 'fatiao-knowledge' && r.enabled)
}

export function listFactoryNav(dataRoot: string): FactoryNavId[] {
  const out: FactoryNavId[] = []
  if (factoryNavEnabled(dataRoot, 'knowledge')) out.push('knowledge')
  return out
}
