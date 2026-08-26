import { capabilityEnabled } from './capabilityRegistry'

export function knowledgeWanted(dataRoot: string | undefined): boolean {
  // knowledge opens via capabilities.knowledge OR capabilities.retrieval
  // (the forward-declared gate).
  return capabilityEnabled(dataRoot, 'knowledge') || capabilityEnabled(dataRoot, 'retrieval')
}
