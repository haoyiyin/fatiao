// MVP action handlers for DslRunner
// Registered by name (exact Chinese match) → handler(ctx, argsRaw)

import type { DslContext, ActionHandler } from './dslRunner'
import type { AutomationBackend } from '../automationIpc'
import type { VariableStore } from '../vars/variableStore'

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/** Replace ${varName} patterns in text with stored variable values */
function substituteVars(text: string, vars: VariableStore): string {
  return text.replace(/\$\{(\w+)\}/g, (_, name) => vars.get(name))
}

export function registerMvpActions(
  register: (name: string, handler: ActionHandler) => void,
  backend: AutomationBackend,
  vars: VariableStore,
  assetsDir: string
): string[] {
  const names: string[] = []

  // ── 输出日志(text) ──
  // C# compat: quoted → literal (strip quotes); unquoted → variable lookup
  register('输出日志', async (ctx, argsRaw) => {
    const trimmed = argsRaw.trim()
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      ctx.log(substituteVars(trimmed.slice(1, -1), vars))
    } else {
      const val = vars.get(trimmed)
      ctx.log(val)
    }
  })
  names.push('输出日志')

  // ── 停止运行() ──
  register('停止运行', async (ctx) => {
    ctx.stop()
  })
  names.push('停止运行')

  // ── 点击位置(x,y) ── MVP: absolute coords only (no window binding, no percent) MVP: absolute coords only (no window binding, no percent)
  register('点击位置', async (ctx, argsRaw) => {
    const parts = argsRaw.split(',')
    if (parts.length < 2) {
      ctx.log(`点击位置: 参数不足，需要 x,y，收到 "${argsRaw}"`)
      return
    }
    const x = parseInt(parts[0].trim(), 10)
    const y = parseInt(parts[1].trim(), 10)
    if (Number.isNaN(x) || Number.isNaN(y)) {
      ctx.log(`点击位置: 坐标无效 "${argsRaw}"`)
      return
    }
    backend.moveTo(x, y)
    backend.leftClick()
  })
  names.push('点击位置')

  // ── 按键操作(模式,键码) ──
  // 模式: 点击=keyPress, 长按=keyDown, 松开=keyUp
  register('按键操作', async (ctx, argsRaw) => {
    const parts = argsRaw.split(',')
    if (parts.length < 2) {
      ctx.log(`按键操作: 参数不足，需要 模式,键码，收到 "${argsRaw}"`)
      return
    }
    const mode = parts[0].trim()
    const vk = parseInt(parts[1].trim(), 10)
    if (Number.isNaN(vk)) {
      ctx.log(`按键操作: 键码无效 "${parts[1]}"`)
      return
    }
    switch (mode) {
      case '点击':
        backend.keyPress(vk)
        break
      case '长按':
        backend.keyDown(vk)
        break
      case '松开':
        backend.keyUp(vk)
        break
      default:
        ctx.log(`按键操作: 未知模式 "${mode}"，支持: 点击, 长按, 松开`)
    }
  })
  names.push('按键操作')

  // ── 变量赋值(name="value" | name=value) ──
  // C# ProcessRunner case: split on first '=', strip optional quotes from value
  register('变量赋值', async (ctx, argsRaw) => {
    const eqIdx = argsRaw.indexOf('=')
    if (eqIdx === -1) {
      ctx.log(`变量赋值: 格式错误，需要 名=值 或 名="值"，收到"${argsRaw}"`)
      return
    }
    const key = argsRaw.slice(0, eqIdx).trim()
    let value = argsRaw.slice(eqIdx + 1).trim()
    // Strip surrounding quotes (both " and ')
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    if (!key) {
      ctx.log(`变量赋值: 变量名不能为空`)
      return
    }
    vars.set(key, value)
  })
  names.push('变量赋值')

  // ── 点击图片(args) ──
  // MVP: supports two forms:
  //   1) 点击图片(x1,y1,x2,y2,picName,deltaColor,sim)
  //   2) 点击图片(保留变量,"窗口标题","picName.bmp",sim×10) — pony-tail: window lookup not implemented
  register('点击图片', async (ctx, argsRaw) => {
    const parts = argsRaw.split(',')
    // Try quoted form: 3+ quoted-style parts
    const qCount = (argsRaw.match(/"/g) || []).length
    if (qCount >= 4) {
      // Quoted form: 保留变量,"窗口标题","picName.bmp",sim×10
      // pony-tail: window lookup skipped — findWindow + GetClientSize needs binding infra
      const re = /"([^"]*)"/g
      const quotedParts: string[] = []
      let m: RegExpExecArray | null
      while ((m = re.exec(argsRaw)) !== null) quotedParts.push(m[1])
      // Now find unquoted trailing sim (last part after last ")
      const lastQuoteIdx = argsRaw.lastIndexOf('"')
      const trailing = lastQuoteIdx >= 0 ? argsRaw.slice(lastQuoteIdx + 1).replace(/^,/, '').trim() : ''
      const simStr = trailing || '9'
      const sim = parseFloat(simStr) / 10
      if (quotedParts.length >= 2) {
        const picName = quotedParts[quotedParts.length - 1] ?? ''
        if (!picName) { ctx.log('点击图片: 缺少图片名'); return }
        const picPath = `${assetsDir}\\${picName}`
        // Use full desktop (0,0,1920,1080) — pony-tail: get actual screen size from Electron
        const result = backend.findPicOp(0, 0, 1920, 1080, picPath, '000000', sim)
        if (result.ret !== -1) {
          backend.moveTo(result.x, result.y)
          backend.leftClick()
        } else {
          ctx.log(`点击图片: 未找到 ${picName}`)
        }
        return
      }
    }

    // Direct-coords form: x1,y1,x2,y2,picName,deltaColor,sim
    if (parts.length < 5) {
      ctx.log(`点击图片: 参数不足，需要 x1,y1,x2,y2,picName[,deltaColor[,sim]]，收到"${argsRaw}"`)
      return
    }
    const x1 = parseInt(parts[0].trim(), 10)
    const y1 = parseInt(parts[1].trim(), 10)
    const x2 = parseInt(parts[2].trim(), 10)
    const y2 = parseInt(parts[3].trim(), 10)
    const picName = parts[4].trim()
    const deltaColor = parts[5]?.trim() || '000000'
    const sim = parts[6] ? parseFloat(parts[6].trim()) : 0.9
    if (Number.isNaN(x1) || Number.isNaN(y1) || Number.isNaN(x2) || Number.isNaN(y2) || !picName) {
      ctx.log(`点击图片: 坐标或图片名无效 "${argsRaw}"`)
      return
    }
    const picPath = `${assetsDir}\\${picName}`
    const result = backend.findPicOp(x1, y1, x2, y2, picPath, deltaColor, sim)
    if (result.ret !== -1) {
      backend.moveTo(result.x, result.y)
      backend.leftClick()
    } else {
      ctx.log(`点击图片: 未找到 ${picName}`)
    }
  })
  names.push('点击图片')

  // ── 鼠标操作(mode[,clickType[,x,y]]) ──
  // C# rawParams[0]=mode, [1]=clickType, [2][3]=coords (int or variable)
  // MVP modes: 绝对移动, 相对移动, 单击, 双击, 滚轮上滑, 滚轮下滑
  // MVP clickTypes: 无, 单击左键, 双击左键, 长按左键, 松开左键, 单击右键, 单击中键
  // pony-tail: 随机移动/轨迹移动/长按右键/松开右键 deferred
  register('鼠标操作', async (ctx, argsRaw) => {
    const parts = argsRaw.split(',')
    if (parts.length < 1) {
      ctx.log(`鼠标操作: 参数不足 "${argsRaw}"`)
      return
    }
    const mode = parts[0].trim()

    const resolveCoord = (raw: string | undefined, idx: number): number | null => {
      if (!raw) return null
      const trimmed = raw.trim()
      const num = parseInt(trimmed, 10)
      if (!Number.isNaN(num)) return num
      const val = vars.get(trimmed)
      if (val !== '') {
        const v = parseInt(val, 10)
        if (!Number.isNaN(v)) return v
      }
      ctx.log(`鼠标操作: 坐标[${idx}]无效 "${trimmed}"`)
      return null
    }

    const clickType = parts[1]?.trim() || '无'

    // Dispatch by mode
    switch (mode) {
      case '绝对移动':
      case '相对移动': {
        const x = resolveCoord(parts[2], 2)
        const y = resolveCoord(parts[3], 3)
        if (x === null || y === null) return
        if (mode === '绝对移动') {
          backend.moveTo(x, y)
        } else {
          backend.moveR(x, y)
        }
        switch (clickType) {
          case '无': break
          case '单击左键': backend.leftClick(); break
          case '双击左键':
            backend.leftClick()
            await sleep(50)
            backend.leftClick()
            break
          case '长按左键': backend.leftDown(); break
          case '松开左键': backend.leftUp(); break
          case '单击右键': backend.rightClick(); break
          case '单击中键': backend.middleClick(); break
          default:
            ctx.log(`鼠标操作: 未知点击类型 "${clickType}"，模式=${mode}`)
        }
        break
      }
      case '单击':
        switch (clickType) {
          case '左键': backend.leftClick(); break
          case '右键': backend.rightClick(); break
          case '中键': backend.middleClick(); break
          default: ctx.log(`鼠标操作: 未知单击目标 "${clickType}"`)
        }
        break
      case '双击':
        switch (clickType) {
          case '左键': backend.leftClick(); backend.leftClick(); break
          case '右键': backend.rightClick(); backend.rightClick(); break
          default: ctx.log(`鼠标操作: 未知双击目标 "${clickType}"`)
        }
        break
      case '长按':
        switch (clickType) {
          case '左键': backend.leftDown(); break
          case '右键': backend.rightDown(); break
          default: ctx.log(`鼠标操作: 未知长按目标 "${clickType}"`)
        }
        break
      case '松开':
        switch (clickType) {
          case '左键': backend.leftUp(); break
          case '右键': backend.rightUp(); break
          default: ctx.log(`鼠标操作: 未知松开目标 "${clickType}"`)
        }
        break
      case '滚轮单击': backend.middleClick(); break
      case '滚轮上滑': backend.wheelUp(); break
      case '滚轮下滑': backend.wheelDown(); break
      default:
        ctx.log(`鼠标操作: 未知模式 "${mode}"`)
    }
  })
  names.push('鼠标操作')

  // ── 查找图片(args) ──
  // MVP: direct-coords form only — x1,y1,x2,y2,picName,deltaColor,sim
  // pony-tail: C# format with "picName" + window title + variable return not implemented
  register('查找图片', async (ctx, argsRaw) => {
    const parts = argsRaw.split(',')
    if (parts.length < 5) {
      ctx.log(`查找图片: 参数不足，需要 x1,y1,x2,y2,picName[,deltaColor[,sim]]，收到"${argsRaw}"`)
      return
    }
    const x1 = parseInt(parts[0].trim(), 10)
    const y1 = parseInt(parts[1].trim(), 10)
    const x2 = parseInt(parts[2].trim(), 10)
    const y2 = parseInt(parts[3].trim(), 10)
    const picName = parts[4].trim()
    const deltaColor = parts[5]?.trim() || '000000'
    const sim = parts[6] ? parseFloat(parts[6].trim()) : 0.9
    if (Number.isNaN(x1) || Number.isNaN(y1) || Number.isNaN(x2) || Number.isNaN(y2) || !picName) {
      ctx.log(`查找图片: 坐标或图片名无效 "${argsRaw}"`)
      return
    }
    const picPath = `${assetsDir}\\${picName}`
    const result = backend.findPicOp(x1, y1, x2, y2, picPath, deltaColor, sim)
    if (result.ret !== -1) {
      ctx.log(`查找图片: 找到 ${picName} 于 (${result.x},${result.y})`)
    } else {
      ctx.log(`查找图片: 未找到 ${picName}`)
    }
  })
  names.push('查找图片')

  return names
}
