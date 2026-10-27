/**
 * ModelPort — custom_* and plugin_* both register here.
 *
 * `custom_*` is host-owned since 2026-10-27: the model page, the CRUD and the
 * three `models-*` agent tools live in the host (`agent/customModels/**`), so
 * there is no capability gate for them any more — `customModelsAllowed()` was
 * deleted with the `models` pack. `capabilities.model` may still be declared by a
 * third-party pack (it gates nothing, and is harmless).
 */

export function registerModelProvider(
  rt: { registerProvider: (id: string, cfg: any) => void },
  id: string,
  cfg: unknown,
): void {
  rt.registerProvider(id, cfg as any)
}
