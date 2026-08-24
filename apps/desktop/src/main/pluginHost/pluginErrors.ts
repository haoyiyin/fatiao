/** Local copies so tsc does not depend on worktree @fatiao/shared junction. */
export const PLUGIN_ERR = {
  NEEDS_MANIFEST: 'E_PLUGIN_NEEDS_MANIFEST',
  DISABLED: 'E_PLUGIN_DISABLED',
  PANE_TAKEN: 'E_PLUGIN_PANE_TAKEN',
  RESERVED_SLUG: 'E_PLUGIN_RESERVED_SLUG',
} as const

export const PLUGIN_ERR_ZH: Record<(typeof PLUGIN_ERR)[keyof typeof PLUGIN_ERR], string> = {
  E_PLUGIN_NEEDS_MANIFEST:
    '插件缺少 plugin.json（api:2）。旧版仅 PLUGIN.md 的包无法加载，请补清单后重新上传。',
  E_PLUGIN_DISABLED: '该能力所属出厂插件已关闭。',
  E_PLUGIN_PANE_TAKEN: '该面板已被其他插件占用。',
  E_PLUGIN_RESERVED_SLUG: '出厂插件 id 不可被工坊/导入覆盖。',
}
