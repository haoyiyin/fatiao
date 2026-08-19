return function apply(ctx) {
  function chip(en, zh) {
    var label = en + ' / ' + zh
    return React.createElement(
      'span',
      {
        title: label,
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          margin: 1,
          padding: '0 4px',
          fontSize: 10,
          lineHeight: '16px',
          border: '1px dashed rgba(59, 130, 246, 0.85)',
          borderRadius: 4,
          background: 'rgba(59, 130, 246, 0.08)',
          color: 'rgba(59, 130, 246, 1)',
          whiteSpace: 'nowrap',
          maxWidth: '100%',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        },
      },
      label,
    )
  }

  var lists = [
    ['conversation.session.header', 'Header', '顶栏'],
    ['conversation.chat.assistant-actions', 'Actions', '气泡旁'],
    ['sidebar.footer.action', 'Sidebar', '侧边栏'],
    ['conversation.input.dock', 'Dock ↑', '上方'],
    ['conversation.input.overlay', 'Overlay', '角标'],
    ['conversation.composer.bar', 'Bar', '工具条'],
    ['conversation.input.left', 'Left', '左侧'],
    ['conversation.input.right', 'Right', '右侧'],
    ['conversation.composer.dock', 'Dock ↓', '下方'],
  ]
  lists.forEach(function (triple, i) {
    var en = triple[1]
    var zh = triple[2]
    ctx.slots.register({ name: triple[0], id: 'slot-demo-' + i }, function Chip() {
      return chip(en, zh)
    })
  })

  ctx.slots.register({ name: 'conversation.input.plan' }, function PlanChip() {
    return chip('Plan', '计划')
  })
  ctx.slots.register({ name: 'conversation.input.model' }, function ModelChip() {
    return chip('Model', '模型')
  })
  ctx.slots.register(
    {
      name: 'conversation.composer',
      select: function () {
        return true
      },
      priority: 10,
    },
    function Wrap(props) {
      return React.createElement(
        'div',
        {
          style: {
            outline: '1px dashed rgba(59, 130, 246, 0.6)',
            outlineOffset: 2,
            borderRadius: 16,
          },
        },
        React.createElement(
          'div',
          {
            style: {
              fontSize: 10,
              lineHeight: '14px',
              color: 'rgba(59, 130, 246, 0.95)',
              padding: '0 8px 2px',
            },
          },
          'Composer / 输入框',
        ),
        props.children,
      )
    },
  )
}
