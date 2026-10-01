@echo off
rem dsoffice.cmd — launch the LibreOffice engine CLI that ships inside the app (Windows).
rem POSIX sibling: dsoffice. The desktop host exports FATIAO_OFFICE_CLI pointing at
rem this file and prepends its directory to PATH.
rem
rem WHY A LAUNCHER AT ALL
rem The engine payload (@deepseek-ai/libreoffice-kit-<platform>, 145-190 MB) is an
rem electron-builder *extraResource*, while the kit body that owns lib\cli.js lives
rem in the app's own module tree. The kit locates the engine by npm module name --
rem require.resolve('@deepseek-ai/libreoffice-kit-<target>/package.json') -- and its
rem public API has no path or env override. The only supported seam is Node's own
rem NODE_PATH, and the LEVEL matters: every NODE_PATH entry is searched as if it
rem were itself a node_modules directory, so the entry must be
rem <resources>\office\<platform>\node_modules (not its parent -- measured in P1-C2).
rem
rem WHY ELECTRON AND NOT `node`
rem In a packaged build the kit body sits inside app.asar, and asar support exists
rem only in Electron's own Node fork (measured on Electron 44: under
rem ELECTRON_RUN_AS_NODE=1 the app binary loads an ESM entry from inside an .asar and
rem resolves bare specifiers through NODE_PATH; plain `node` fails on the archive).
rem ELECTRON_RUN_AS_NODE=1 makes the app binary behave as plain Node -- same
rem precedent as the steam helper (src/main/workshop/steamHelper/helperHost.ts).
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

rem -- the engine payload must be staged, or there is nothing to launch -------------
set "STAGED_MODULES=%OFFICE_DIR%\%PLATFORM%\node_modules"
if not exist "%STAGED_MODULES%\@deepseek-ai" goto :nopayload
dir /b /ad "%STAGED_MODULES%\@deepseek-ai\libreoffice-kit-*" >nul 2>&1
if errorlevel 1 goto :nopayload

rem -- NODE_PATH: the staged node_modules, plus any dev/test extras ----------------
set "NODE_PATH=%STAGED_MODULES%"
if defined FATIAO_NODE set "NODE_PATH=%NODE_PATH%;%FATIAO_NODE%"
if defined ORIG_NODE_PATH set "NODE_PATH=%NODE_PATH%;%ORIG_NODE_PATH%"

rem -- lib\cli.js: first hit wins. app.asar.unpacked comes BEFORE app.asar on purpose:
rem    measured in this batch, the kit's engine probe cannot work when the kit body is
rem    loaded FROM inside an asar (Electron's asar-patched lstatSync answers null for a
rem    miss where the kit tests for undefined), so an unpacked kit is the packaged
rem    shape that works. The asar entry is virtual: only the archive itself can be
rem    tested here, Electron resolves the rest. -------------------------------------
set "KIT_REL=node_modules\@deepseek-ai\libreoffice-kit\lib\cli.js"
set "KIT_CLI=%FATIAO_OFFICE_KIT_CLI%"
if not defined KIT_CLI if exist "%OFFICE_DIR%\kit\lib\cli.js" set "KIT_CLI=%OFFICE_DIR%\kit\lib\cli.js"
if not defined KIT_CLI if exist "%RESOURCES%\app.asar.unpacked\%KIT_REL%" set "KIT_CLI=%RESOURCES%\app.asar.unpacked\%KIT_REL%"
if not defined KIT_CLI if exist "%RESOURCES%\app.asar" set "KIT_CLI=%RESOURCES%\app.asar\%KIT_REL%"
if not defined KIT_CLI if exist "%RESOURCES%\..\..\..\%KIT_REL%" set "KIT_CLI=%RESOURCES%\..\..\..\%KIT_REL%"
if not defined KIT_CLI if exist "%STAGED_MODULES%\@deepseek-ai\libreoffice-kit\lib\cli.js" set "KIT_CLI=%STAGED_MODULES%\@deepseek-ai\libreoffice-kit\lib\cli.js"
if not defined KIT_CLI goto :nokit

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
>&2 echo dsoffice: cannot locate the engine CLI (%KIT_REL%): looked in ^<resources^>\office\kit,^
 app.asar[.unpacked], the staged tree and the dev repo. Set FATIAO_OFFICE_KIT_CLI to override.
endlocal & exit /b 5

:noelectron
>&2 echo dsoffice: no interpreter found: no Fatiao.exe next to ^<resources^>, no dev^
 node_modules\electron, and no node.exe on PATH. Set FATIAO_OFFICE_ELECTRON.
endlocal & exit /b 6
