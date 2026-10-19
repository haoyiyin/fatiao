// Windows pack UI brick. The family itself is registered by familyTools; this
// brick only owns the plugin.config seat so a macOS/Linux user who opens the
// pack sees WHY it exposes no tools instead of an empty page.
return (ctx) => {
  const { slots, t } = ctx
  const ConfigPage = () =>
    React.createElement(
      'div',
      { style: { padding: '16px 8px', color: '#888', lineHeight: 1.6 } },
      t('plugin.windows.config.windowsOnly'),
    )
  const dispose = slots.register(
    {
      name: 'plugin.config',
      id: 'windows',
      order: 20,
      registrant: 'windows',
      priority: 50,
    },
    ConfigPage,
  )
  return () => {
    if (typeof dispose === 'function') dispose()
  }
}
