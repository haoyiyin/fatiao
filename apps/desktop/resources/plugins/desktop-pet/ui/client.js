// Config page. The pet window lives in backend.js.
return (ctx) => {
  const { useState, useEffect } = React
  const h = React.createElement

  function draw(node, look) {
    if (!node || !look) return
    const g = node.getContext('2d')
    g.clearRect(0, 0, 48, 48)
    look.rows.forEach((row, y) => {
      for (let x = 0; x < row.length; x++) {
        const color = look.colors[row[x]]
        if (!color) continue
        g.fillStyle = color
        g.fillRect(x, y, 1, 1)
      }
    })
    const blob = (cx, cy, rx, ry, color) => {
      g.fillStyle = color
      for (let y = Math.floor(cy - ry); y <= Math.ceil(cy + ry); y++) {
        for (let x = Math.floor(cx - rx); x <= Math.ceil(cx + rx); x++) {
          const dx = (x + 0.5 - cx) / rx
          const dy = (y + 0.5 - cy) / ry
          if (dx * dx + dy * dy <= 1) g.fillRect(x, y, 1, 1)
        }
      }
    }
    const f = look.face
    for (const eye of f.eyes) {
      blob(eye[0], eye[1], f.eyeR, f.eyeR, look.colors.w)
      if (f.pupil === 'slit') blob(eye[0] + 0.4, eye[1] + 0.5, 0.95, f.eyeR * 0.8, look.colors.e)
      else blob(eye[0] + 0.9, eye[1] + 0.5, f.eyeR * 0.6, f.eyeR * 0.6, look.colors.e)
      blob(eye[0] + 1.5, eye[1] - 1.3, 0.95, 0.95, look.colors.w)
    }
    if (f.tongue) blob(f.mouth[0], f.mouth[1] + 3.2, 2, 2.2, look.colors.h)
    for (const dx of [-1, 1]) g.fillRect(f.mouth[0] + dx, f.mouth[1], 1, 1)
    g.fillRect(f.mouth[0], f.mouth[1] + 1, 1, 1)
    for (const spot of f.blush) blob(spot[0], spot[1], 1.9, 1.9, look.colors.h)
  }

  function PetConfig() {
    const [on, setOn] = useState(true)
    const [looks, setLooks] = useState([])
    const [current, setCurrent] = useState('dog')
    useEffect(() => {
      ctx.host.call('getState', {}).then((s) => {
        setLooks((s && s.looks) || [])
        setCurrent((s && s.look) || 'dog')
        setOn(!s || s.shown !== false)
      }).catch((err) => console.error('[desktop-pet] getState', err))
    }, [])
    const toggle = (checked) => {
      setOn(checked)
      ctx.host.call('setShown', { shown: checked }).catch((err) => {
        console.error('[desktop-pet] setShown', err)
        setOn(!checked)
      })
    }
    const pick = (id) => {
      ctx.host.call('setLook', { id: id }).then(() => setCurrent(id)).catch((err) => {
        console.error('[desktop-pet] setLook', err)
      })
    }
    const en = ctx.settings && ctx.settings.locale === 'en'
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 12, maxWidth: 520 } },
      h('div', { style: { fontWeight: 600 } }, ctx.t('plugin.desktop-pet.config.title')),
      h('div', { style: { opacity: 0.7 } }, ctx.t('plugin.desktop-pet.config.hint')),
      h(
        'label',
        { style: { display: 'flex', alignItems: 'center', gap: 8 } },
        h(antd.Switch, { checked: on, onChange: toggle }),
        ctx.t('plugin.desktop-pet.config.show'),
      ),
      h(
        'div',
        { style: { display: 'flex', flexWrap: 'wrap', gap: 12 } },
        looks.map((look) => h(
          'button',
          {
            key: look.id,
            type: 'button',
            onClick: () => pick(look.id),
            style: {
              border: look.id === current ? '2px solid #1f6fe5' : '2px solid transparent',
              background: 'transparent',
              borderRadius: 8,
              padding: 4,
              cursor: 'pointer',
            },
          },
          h('canvas', {
            width: 48,
            height: 48,
            ref: (node) => draw(node, look),
            style: { width: 96, height: 96, imageRendering: 'pixelated', display: 'block' },
          }),
          h('div', { style: { fontSize: 12, textAlign: 'center' } }, ctx.t('plugin.desktop-pet.look.' + look.id) || (en ? look.id : look.id)),
        )),
      ),
    )
  }

  ctx.slots.register({ name: 'plugin.config', id: 'desktop-pet' }, PetConfig)
}
