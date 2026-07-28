import koffi from 'koffi'

export const POINT = koffi.struct('POINT', {
  x: 'int32',
  y: 'int32'
})

export const MOUSEINPUT = koffi.struct('MOUSEINPUT', {
  dx: 'int32',
  dy: 'int32',
  mouseData: 'uint32',
  dwFlags: 'uint32',
  time: 'uint32',
  dwExtraInfo: 'intptr_t'
})

export const KEYBDINPUT = koffi.struct('KEYBDINPUT', {
  wVk: 'uint16',
  wScan: 'uint16',
  dwFlags: 'uint32',
  time: 'uint32',
  dwExtraInfo: 'intptr_t'
})

export const HARDWAREINPUT = koffi.struct('HARDWAREINPUT', {
  uMsg: 'uint32',
  wParamL: 'uint16',
  wParamH: 'uint16'
})

export const INPUTUNION = koffi.union('INPUTUNION', {
  mi: MOUSEINPUT,
  ki: KEYBDINPUT,
  hi: HARDWAREINPUT
})

export const INPUT = koffi.struct('INPUT', {
  type: 'uint32',
  U: INPUTUNION
})

export function assertInputLayout(): void {
  if (process.platform !== 'win32') return
  const size = koffi.sizeof(INPUT)
  // Mirror ActionLib NativeMethods: 28 (x86) or 40 (x64)
  if (size !== 28 && size !== 40) {
    throw new Error(
      `INPUT size is ${size}, expected 28 (x86) or 40 (x64). Wrong platform target?`
    )
  }
}

// Guard: run at module load on win32
assertInputLayout()
