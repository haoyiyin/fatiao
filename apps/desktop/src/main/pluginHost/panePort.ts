/**
 * Pane ownership. Last-enabled wins for a single pane.
 * output remains unwired (P3) but claim is not gated on inject anymore.
 */
export type PaneName =
  | 'output'
  | 'evolution'
  | 'composer'
  | 'knowledge'
  | 'automation'
  | 'settings.model'

const owners = new Map<PaneName, string>()

export function claimPane(pane: PaneName, slug: string, _inject: readonly string[] = []): { ok: true } | { ok: false; code: 'E_PLUGIN_PANE_TAKEN' | 'E_PLUGIN_DISABLED' } {
  owners.set(pane, slug)
  return { ok: true }
}

export function paneOwner(pane: PaneName): string | undefined {
  return owners.get(pane)
}

export function releasePanes(slug: string): void {
  for (const [pane, owner] of owners) {
    if (owner === slug) owners.delete(pane)
  }
}
