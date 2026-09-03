// Stub for 'electron' in the worker bundle.
// Electron 44 under ELECTRON_RUN_AS_NODE=1 cannot resolve bare 'electron' (MODULE_NOT_FOUND).
// The single-file agentWorker bundle hoists top-level require("electron") from main-process-only
// modules (e.g. artifact/pdf, htmlToPptx, pi-tui) that are never invoked in the worker. Worker code
// already guards with `if (app)` etc., so all APIs are defined as undefined here. Vite aliases
// 'electron' to this file in electron.vite.worker.config.ts only; the main bundle keeps real electron external.

export const app = undefined;
export const BrowserWindow = undefined;
export const ipcMain = undefined;
export const ipcRenderer = undefined;
export const session = undefined;
export const shell = undefined;
export const dialog = undefined;
export const clipboard = undefined;
export const net = undefined;
export const nativeTheme = undefined;
export const Menu = undefined;
export const globalShortcut = undefined;
export const screen = undefined;
export const Notification = undefined;
export const Tray = undefined;
export const powerMonitor = undefined;
export const webContents = undefined;
export const systemPreferences = undefined;
export const nativeImage = undefined;
export const protocol = undefined;
export const webFrame = undefined;
export const desktopCapturer = undefined;
export const autoUpdater = undefined;
export const crashReporter = undefined;
export const inAppPurchase = undefined;
export const contentTracing = undefined;
export const safeStorage = undefined;
export const utilityProcess = undefined;
export const WebContentsView = undefined;
export const BaseWindow = undefined;
export const View = undefined;

const stub = {
  app: undefined,
  BrowserWindow: undefined,
  ipcMain: undefined,
  ipcRenderer: undefined,
  session: undefined,
  shell: undefined,
  dialog: undefined,
  clipboard: undefined,
  net: undefined,
  nativeTheme: undefined,
  Menu: undefined,
  globalShortcut: undefined,
  screen: undefined,
  Notification: undefined,
  Tray: undefined,
  powerMonitor: undefined,
  webContents: undefined,
  systemPreferences: undefined,
  nativeImage: undefined,
  protocol: undefined,
  webFrame: undefined,
  desktopCapturer: undefined,
  autoUpdater: undefined,
  crashReporter: undefined,
  inAppPurchase: undefined,
  contentTracing: undefined,
  safeStorage: undefined,
  utilityProcess: undefined,
  WebContentsView: undefined,
  BaseWindow: undefined,
  View: undefined,
} as const;

export default stub;
