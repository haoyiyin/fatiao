
export const app={getPath:()=>'C:/tmp', getAppPath:()=>'C:/tmp', getVersion:()=>'0', isPackaged:false};
export const ipcMain={handle:()=>{}, on:()=>{}, removeHandler:()=>{}};
export const ipcRenderer={on:()=>{}, invoke:async()=>{}};
export const dialog={showOpenDialog:async()=>({canceled:true}), showSaveDialog:async()=>({canceled:true})};
export const shell={openExternal:async()=>{}};
export const BrowserWindow={getAllWindows:()=>[], fromWebContents:()=>null};
export const session={defaultSession:{}};
export default {app, ipcMain, dialog, shell, BrowserWindow, session};
