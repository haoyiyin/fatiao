@echo off
rem dsoffice.cmd — launch the LibreOffice engine CLI that ships inside the app (Windows).
rem POSIX sibling: dsoffice. The desktop host exports FATIAO_OFFICE_CLI pointing at
rem this file and prepends its directory to PATH.
rem
rem WHY A LAUNCHER AT ALL
rem The engine payload (@deepseek-ai/libreoffice-kit-<platform>) AND the kit body that
rem owns lib\cli.js are one electron-builder *extraResource* tree:
rem
rem   <resources>\office\<platform>\node_modules\@deepseek-ai\libreoffice-kit[-<target>]\
rem
rem The kit locates the engine by npm module name —
rem require.resolve('@deepseek-ai/libreoffice-kit-<target>/package.json') — and its public
rem API has no path or env override. That one require is CJS, so it resolves through the
rem ordinary ancestor walk: from the staged kit's own lib\ directory Node reaches
rem <resources>\office\<platform>\node_modules and finds the engine payload there.
rem
rem WHY THE KIT IS RUN FROM THE STAGED TREE, NOT FROM app.asar (P1-C4)
rem The kit's entry points are ESM. Two measured facts decide the layout:
rem   1. Node's ESM resolver does NOT consult NODE_PATH. NODE_PATH only feeds the CJS
rem      resolver (Module.globalPaths), so putting the staged node_modules on NODE_PATH
rem      cannot make `import "fflate"` work — and every ESM dependency of the kit
rem      (fflate -> fontkit -> restructure / @swc/helpers, saxes -> xmlchars, ...) is
rem      reached through a plain ESM import.
rem   2. A kit loaded from inside app.asar cannot reach its dependencies either, and an
rem      app.asar.unpacked kit body paired with an app.asar dependency closure resolves
rem      neither: measured out-of-repo, `dsoffice convert` died with
rem      ERR_MODULE_NOT_FOUND: Cannot find package 'fflate' while the SAME artifact
rem      passed inside the repo only because Node's walk escaped dist-electron into the
rem      monorepo's node_modules (a false green — P0-B5 / P1-C4).
rem Staging the kit body next to the engine payload, together with its whole runtime
rem dependency closure, makes the tree self-resolving.
rem
rem NODE_PATH is still exported because the CJS `require("koffi")` in the win32-only
rem windowsPipes() path honours it (and any other CJS helper does). It is a fallback,
rem never what makes the ESM closure resolve. The LEVEL matters: every NODE_PATH entry
rem is searched as if it were itself a node_modules directory, so the entry must be
rem <resources>\office\<platform>\node_modules (not its parent -- measured in P1-C2).
rem
rem WHY ELECTRON AND NOT `node`
rem ELECTRON_RUN_AS_NODE=1 makes the app binary behave as plain Node, so one interpreter
rem ships with the product and no system Node is required. Same precedent as the steam
rem helper (src/main/workshop/steamHelper/helperHost.ts).
rem
rem DEVELOPER / TEST OVERRIDES
rem   FATIAO_OFFICE_ELECTRON  explicit Electron (or plain node) binary
rem   FATIAO_OFFICE_KIT_CLI   explicit path to the kit's lib\cli.js
rem   FATIAO_NODE             extra NODE_PATH entry, appended after the staged dir
rem
rem Everything the launcher cannot find is a hard error with a non-zero exit: a
rem silent no-op would look like a conversion that succeeded and produced nothing.
rem
rem setlocal keeps our NODE_PATH/ELECTRON_RUN_AS_NODE out of the caller's session;
rem children started inside the block still inherit them.
setlocal enableextensions

set "ORIG_NODE_PATH=%NODE_PATH%"

for %%I in ("%~dp0..") do set "OFFICE_DIR=%%~fI"
for %%I in ("%~dp0..\..") do set "RESOURCES=%%~fI"

if /I "%PROCESSOR_ARCHITECTURE%"=="ARM64" (set "PLATFORM=win32-arm64") else (set "PLATFORM=win32-x64")

rem -- VC++ runtime (win-arm64-FD-2). The engine helper imports MSVCP140/VCRUNTIME140;
rem    a machine without the 2015-2022 redistributable fails it with 0xC0000135
rem    (STATUS_DLL_NOT_FOUND). The kb pack stages the official 9 DLLs next to the
rem    plugins, so put that dir first on PATH for this process tree: the host's own
rem    installVcRuntimePath only patches the Electron process env, and this launcher
rem    re-reads the machine PATH from a fresh cmd.exe when a skill shells out.
set "MSVC_DIR=%RESOURCES%\plugins\knowledge\vendor\msvc\%PLATFORM%"
if exist "%MSVC_DIR%\vcruntime140.dll" set "PATH=%MSVC_DIR%;%PATH%"

rem -- the engine payload must be staged, or there is nothing to launch -------------
set "STAGED_MODULES=%OFFICE_DIR%\%PLATFORM%\node_modules"
if not exist "%STAGED_MODULES%\@deepseek-ai" goto :nopayload
dir /b /ad "%STAGED_MODULES%\@deepseek-ai\libreoffice-kit-*" >nul 2>&1
if errorlevel 1 goto :nopayload

rem -- the staged tree is the ONE place the kit lives (P1-C4). No app.asar / app.asar.unpacked
rem    / repo fallback on purpose: a second copy of the kit would be resolved differently and
rem    behave differently, which is the bug this change removes. Missing -> hard error. -----
set "KIT_REL=node_modules\@deepseek-ai\libreoffice-kit\lib\cli.js"
set "KIT_CLI=%FATIAO_OFFICE_KIT_CLI%"
if not defined KIT_CLI if exist "%STAGED_MODULES%\@deepseek-ai\libreoffice-kit\lib\cli.js" set "KIT_CLI=%STAGED_MODULES%\@deepseek-ai\libreoffice-kit\lib\cli.js"
if not defined KIT_CLI goto :nokit

rem -- NODE_PATH: the staged node_modules, plus any dev/test extras. CJS fallback only:
rem    ESM ignores NODE_PATH entirely. ----------------------------------------------
set "NODE_PATH=%STAGED_MODULES%"
if defined FATIAO_NODE set "NODE_PATH=%NODE_PATH%;%FATIAO_NODE%"
if defined ORIG_NODE_PATH set "NODE_PATH=%NODE_PATH%;%ORIG_NODE_PATH%"

rem -- the interpreter: the app's own Electron, else the dev checkout, else node ---
set "ELECTRON_BIN=%FATIAO_OFFICE_ELECTRON%"
if not defined ELECTRON_BIN if exist "%RESOURCES%\..\Fatiao.exe" set "ELECTRON_BIN=%RESOURCES%\..\Fatiao.exe"
if not defined ELECTRON_BIN if exist "%RESOURCES%\..\..\..\node_modules\electron\dist\electron.exe" set "ELECTRON_BIN=%RESOURCES%\..\..\..\node_modules\electron\dist\electron.exe"
if not defined ELECTRON_BIN for %%I in (node.exe) do if not defined ELECTRON_BIN set "ELECTRON_BIN=%%~$PATH:I"
if not defined ELECTRON_BIN goto :noelectron

set "ELECTRON_RUN_AS_NODE=1"
"%ELECTRON_BIN%" "%KIT_CLI%" %*
set "RC=%ERRORLEVEL%"
endlocal & exit /b %RC%

:nopayload
>&2 echo dsoffice: engine payload is not staged: %STAGED_MODULES%\@deepseek-ai is missing.^
 Stage it with "node apps/desktop/scripts/stage-office-engine.mjs --platform %PLATFORM%" or reinstall the app.
endlocal & exit /b 4

:nokit
>&2 echo dsoffice: cannot locate the engine CLI in the staged tree (%STAGED_MODULES%\%KIT_REL%).^
 Re-stage it with "node apps/desktop/scripts/stage-office-engine.mjs --platform %PLATFORM%", or set FATIAO_OFFICE_KIT_CLI to override.
endlocal & exit /b 5

:noelectron
>&2 echo dsoffice: no interpreter found: no Fatiao.exe next to ^<resources^>, no dev^
 node_modules\electron, and no node.exe on PATH. Set FATIAO_OFFICE_ELECTRON.
endlocal & exit /b 6
