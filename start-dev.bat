@echo off
setlocal EnableExtensions
set "PROJECT_ROOT=%~dp0"
cd /d "%PROJECT_ROOT%"
rem Dedicated copied test profile; never share the running stable database.
set "ASTERDESK_DEV=1"
set "ASTERDESK_DATA_DIR=D:\asterdesk-dev-data-v0151"
set "PATH=%LOCALAPPDATA%\npm;%USERPROFILE%\.cargo\bin;%PATH%"
set "ELECTRON_RUN_AS_NODE="
where node >nul 2>nul
if errorlevel 1 goto missingNode
set "PNPM_CMD="
for /f "delims=" %%P in ('where pnpm.cmd 2^>nul') do if not defined PNPM_CMD set "PNPM_CMD=%%P"
if not defined PNPM_CMD goto missingPnpm
set "VS_ROOT="
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if exist "%VSWHERE%" for /f "usebackq delims=" %%V in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VS_ROOT=%%V"
if not defined VS_ROOT if exist "D:\visual studio\VC\Auxiliary\Build\vcvars64.bat" set "VS_ROOT=D:\visual studio"
if not defined VS_ROOT goto missingCompiler
call "%VS_ROOT%\VC\Auxiliary\Build\vcvars64.bat"
if errorlevel 1 goto failed
where link.exe >nul 2>nul
if errorlevel 1 goto missingCompiler
where rc.exe >nul 2>nul
if errorlevel 1 goto missingSdk
where cargo.exe >nul 2>nul
if errorlevel 1 goto missingCargo
echo [DEV] Data directory: %ASTERDESK_DATA_DIR%
echo [DEV] Checking dependencies...
call "%PNPM_CMD%" install --frozen-lockfile
if errorlevel 1 goto failed
echo [DEV] Building workspace dependencies...
call "%PNPM_CMD%" --filter "./packages/**" --fail-if-no-match -r build
if errorlevel 1 goto failed
echo [DEV] Building Rust host...
cargo build -p host-core
if errorlevel 1 goto failed
echo [DEV] Starting Electron-Vite. Keep this window open for hot updates.
node scripts\dev-electron.mjs
if errorlevel 1 goto failed
exit /b 0
:missingNode
echo [ERROR] Node.js 22.19 or newer is required.
goto failed
:missingPnpm
echo [ERROR] pnpm.cmd was not found. Expected in PATH or %LOCALAPPDATA%\npm.
goto failed
:missingCompiler
echo [ERROR] Visual Studio C++ x64 compiler tools were not found.
goto failed
:missingSdk
echo [ERROR] Windows SDK rc.exe was not found after initializing Visual Studio.
goto failed
:missingCargo
echo [ERROR] Rust cargo.exe was not found.
goto failed
:failed
echo [ERROR] Development startup failed. Review the error above.
pause
exit /b 1
