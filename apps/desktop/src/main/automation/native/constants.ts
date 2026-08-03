// Win32 INPUT types
export const INPUT_MOUSE = 0
export const INPUT_KEYBOARD = 1

// Mouse event flags
export const MOUSEEVENTF_MOVE = 0x0001
export const MOUSEEVENTF_LEFTDOWN = 0x0002
export const MOUSEEVENTF_LEFTUP = 0x0004
export const MOUSEEVENTF_RIGHTDOWN = 0x0008
export const MOUSEEVENTF_RIGHTUP = 0x0010
export const MOUSEEVENTF_MIDDLEDOWN = 0x0020
export const MOUSEEVENTF_MIDDLEUP = 0x0040
export const MOUSEEVENTF_WHEEL = 0x0800
export const MOUSEEVENTF_ABSOLUTE = 0x8000
export const MOUSEEVENTF_VIRTUALDESK = 0x4000

// Keyboard event flags
export const KEYEVENTF_KEYUP = 0x0002
export const KEYEVENTF_UNICODE = 0x0004
export const KEYEVENTF_SCANCODE = 0x0008

// Window message constants
export const WM_CLOSE = 0x0010
export const WM_KEYDOWN = 0x0100
export const WM_KEYUP = 0x0101
export const WM_CHAR = 0x0102
export const WM_MOUSEMOVE = 0x0200
export const WM_LBUTTONDOWN = 0x0201
export const WM_LBUTTONUP = 0x0202
export const WM_RBUTTONDOWN = 0x0204
export const WM_RBUTTONUP = 0x0205
export const WM_MBUTTONDOWN = 0x0207
export const WM_MBUTTONUP = 0x0208
export const WM_MOUSEWHEEL = 0x020A

// Mouse key state flags
export const MK_LBUTTON = 0x0001
export const MK_RBUTTON = 0x0002
export const MK_MBUTTON = 0x0010

// WHEEL_DELTA
export const WHEEL_DELTA = 120

// Window Long indexes
export const GWL_EXSTYLE = -20

// Extended window styles
export const WS_EX_TOPMOST = 0x00000008

// SetWindowPos special HWND values
export const HWND_TOPMOST = -1
export const HWND_NOTOPMOST = -2

// ShowWindow commands
export const SW_HIDE = 0
export const SW_SHOWNORMAL = 1
export const SW_SHOWMAXIMIZED = 3
export const SW_SHOW = 5
export const SW_MINIMIZE = 6

// SetWindowPos flags
export const SWP_NOSIZE = 0x0001
export const SWP_NOMOVE = 0x0002
export const SWP_NOZORDER = 0x0004
