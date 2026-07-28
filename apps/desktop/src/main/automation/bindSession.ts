export interface BindSession {
  hwnd: number
  displayMode: string
  mouseMode: string
  keypadMode: string
  mode: number
  isBound: boolean
  showErrorMsg: boolean
  virtualX: number
  virtualY: number
}

export function createBindSession(): BindSession {
  return {
    hwnd: 0,
    displayMode: '',
    mouseMode: '',
    keypadMode: '',
    mode: 0,
    isBound: false,
    showErrorMsg: false,
    virtualX: 0,
    virtualY: 0
  }
}

export function clearBindSession(s: BindSession): void {
  s.hwnd = 0
  s.displayMode = ''
  s.mouseMode = ''
  s.keypadMode = ''
  s.mode = 0
  s.isBound = false
  s.showErrorMsg = false
  s.virtualX = 0
  s.virtualY = 0
}

// Mirror C# UseWindowsMouse / UseWindowsKeypad
export function useWindowsMouse(s: BindSession): boolean {
  return s.isBound && s.mouseMode === 'windows'
}

export function useWindowsKeypad(s: BindSession): boolean {
  return s.isBound && s.keypadMode === 'windows'
}

// Mirror C# MakeLParam: (y << 16) | (x & 0xFFFF)
export function makeLParam(x: number, y: number): number {
  return ((y << 16) | (x & 0xFFFF)) >>> 0
}
