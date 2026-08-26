import { portEnabled } from './portRegistry'
import { capabilityEnabled } from './capabilityRegistry'

export function knowledgeWanted(dataRoot: string | undefined): boolean {
  // Legacy `ports: ['knowledge']` alias kept until S1.6; capabilities.retrieval
  // is the forward-declared gate.
  return capabilityEnabled(dataRoot, 'knowledge') || capabilityEnabled(dataRoot, 'retrieval')
}
