return function apply(ctx) {
  function chip(label) {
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
          border: '1px dashed rgba(250, 204, 21, 0.75)',
          borderRadius: 4,
          color: 'rgba(250, 204, 21, 0.95)',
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
    ['conversation.session.header', 'header'],
    ['conversation.chat.assistant-actions', 'actions'],
    ['sidebar.footer.action', 'sidebar'],
    ['conversation.input.dock', 'dock↑'],
    ['conversation.input.overlay', 'overlay'],
    ['conversation.composer.bar', 'bar'],
    ['conversation.input.left', 'left'],
    ['conversation.input.right', 'right'],
    ['conversation.composer.dock', 'dock↓'],
  ]
  lists.forEach(function (pair, i) {
    var label = pair[1]
    ctx.slots.register({ name: pair[0], id: 'slot-demo-' + i }, function Chip() {
      return chip(label)
    })
  })

  ctx.slots.register({ name: 'conversation.input.plan' }, function PlanChip() {
    return chip('plan')
  })
  ctx.slots.register({ name: 'conversation.input.model' }, function ModelChip() {
    return chip('model')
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
            outline: '1px dashed rgba(250, 204, 21, 0.55)',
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
              color: 'rgba(250, 204, 21, 0.85)',
              padding: '0 8px 2px',
            },
          },
          'composer',
        ),
        props.children,
      )
    },
  )
}
