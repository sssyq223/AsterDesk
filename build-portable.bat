@echo off
setlocal EnableExtensions
cd /d "%~dp0"
set "PATH=%LOCALAPPDATA%\npm;%USERPROFILE%\.cargo\bin;%PATH%"
set "ELECTRON_RUN_AS_NODE="
set "ASTERDESK_DEV="
set "ELECTRON_RENDERER_URL="
set "CARGO_TARGET_DIR=%CD%\target"
set "CSC_IDENTITY_AUTO_DISCOVERY=false"
set "VS_ROOT="
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if exist "%VSWHERE%" for /f "usebackq delims=" %%V in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VS_ROOT=%%V"
if not defined VS_ROOT if exist "D:\visual studio\VC\Auxiliary\Build\vcvars64.bat" set "VS_ROOT=D:\visual studio"
if not defined VS_ROOT goto failed
call "%VS_ROOT%\VC\Auxiliary\Build\vcvars64.bat"
if errorlevel 1 goto failed
call pnpm.cmd install --frozen-lockfile
if errorlevel 1 goto failed
call pnpm.cmd --filter "./packages/**" --fail-if-no-match -r build
if errorlevel 1 goto failed
call pnpm.cmd --filter @asterdesk/desktop typecheck
if errorlevel 1 goto failed
cargo build --release -p host-core
if errorlevel 1 goto failed
call pnpm.cmd --filter @asterdesk/desktop bundle:runtime
if errorlevel 1 goto failed
call pnpm.cmd --filter @asterdesk/desktop build
if errorlevel 1 goto failed
call pnpm.cmd --filter @asterdesk/desktop exec electron-builder --win portable --x64 --publish never -c.win.signExecutable=false
if errorlevel 1 goto failed
echo [OK] Portable built in apps\desktop\release. Nothing was started or published.
exit /b 0
:failed
echo [ERROR] Portable build failed. Review the output above.
exit /b 1
