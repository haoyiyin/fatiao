/**
 * Composer model dropdown sentinel row.
 *
 * The model Select always ends with an "add model" row that jumps to Settings → Model.
 * The sentinel value must NEVER enter the real options array: displayModelValue,
 * sendDisabled (`options.length >= 1`) and the context ring all read that array.
 */
export const ADD_MODEL_OPTION_VALUE = '__fatiao_add_model__'

/** Returns a NEW array — input untouched. The add row is appended last, always
 *  (0-model case included) and is never deduped away. */
export function withAddModelRow<T extends { label: string; value: string }>(
  options: T[],
  label: string,
): Array<T | { label: string; value: string }> {
  return [...options, { label, value: ADD_MODEL_OPTION_VALUE }]
}

export function isAddModelValue(v: string | undefined): boolean {
  return v === ADD_MODEL_OPTION_VALUE
}
