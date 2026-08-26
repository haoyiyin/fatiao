/**
 * ModelPort — custom_* and plugin_* both register here.
 * fatiao.models disable unregisters custom_* only. plugin_* stay.
 */
import { capabilityEnabled } from './capabilityRegistry'

export function customModelsAllowed(dataRoot: string | undefined): boolean {
  return capabilityEnabled(dataRoot, 'model')
}

export function registerModelProvider(
  rt: { registerProvider: (id: string, cfg: any) => void },
  id: string,
  cfg: unknown,
): void {
  rt.registerProvider(id, cfg as any)
}

export function unregisterModelProvider(
  rt: { unregisterProvider: (id: string) => void },
  id: string,
): void {
  rt.unregisterProvider(id)
}
