@echo off
setlocal
cd /d "%~dp0"
title PDF Guard Remover - Development

if exist "%LocalAppData%\Programs\nodejs\node.exe" set "PATH=%LocalAppData%\Programs\nodejs;%PATH%"
if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
if exist ".venv\Scripts\python.exe" (
  set "PATH=%CD%\.venv\Scripts;%PATH%"
) else (
  if exist "%LocalAppData%\Programs\Python\Python312\python.exe" set "PATH=%LocalAppData%\Programs\Python\Python312;%LocalAppData%\Programs\Python\Python312\Scripts;%PATH%"
)

set "NPM_CMD=%ProgramFiles%\nodejs\npm.cmd"
if not exist "%NPM_CMD%" set "NPM_CMD=%LocalAppData%\Programs\nodejs\npm.cmd"
if not exist "%NPM_CMD%" (
  set "NPM_CMD="
  for /f "delims=" %%I in ('where npm.cmd 2^>nul') do set "NPM_CMD=%%I"
)

if not defined NPM_CMD (
  echo [ERROR] Node.js npm.cmd was not found.
  echo Install Node.js and try again.
  goto :end
)

call :ensure_python_venv
if errorlevel 1 goto :failed

call :dependencies_ready
if errorlevel 1 (
  echo Installing Node.js dependencies...
  call "%NPM_CMD%" install
  if errorlevel 1 goto :failed
  call :dependencies_ready
  if errorlevel 1 goto :failed
)

echo Starting the development app. Closing this window stops the app.
call "%NPM_CMD%" run dev
if errorlevel 1 goto :failed
goto :end

:ensure_python_venv
if exist ".venv\Scripts\python.exe" exit /b 0
echo [INFO] Python .venv was not found. Checking system Python...
set "SYS_PY="
py -3.12 -c "import sys" >nul 2>&1
if not errorlevel 1 (
  set "SYS_PY=py -3.12"
) else (
  python -c "import sys" >nul 2>&1
  if not errorlevel 1 set "SYS_PY=python"
)

if not defined SYS_PY (
  echo [WARN] System Python not found. App will attempt to use default system command.
  exit /b 0
)

echo [INFO] Creating .venv using %SYS_PY%...
%SYS_PY% -m venv .venv
if errorlevel 1 (
  echo [WARN] Failed to create .venv. Continuing with system Python.
  exit /b 0
)

echo [INFO] Installing Python dependencies into .venv...
.venv\Scripts\python.exe -m pip install --upgrade pip
.venv\Scripts\python.exe -m pip install -r requirements.txt pyinstaller
set "PATH=%CD%\.venv\Scripts;%PATH%"
exit /b 0

:dependencies_ready
if not exist "node_modules\.bin\concurrently.cmd" exit /b 1
if not exist "node_modules\.bin\vite.cmd" exit /b 1
if not exist "node_modules\.bin\wait-on.cmd" exit /b 1
if not exist "node_modules\.bin\electron.cmd" exit /b 1
exit /b 0

:failed
echo.
echo [ERROR] Startup failed. Check the output above.

:end
pause
endlocal
