@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title PDF Guard Remover - Windows x64 Packager

set "NO_PAUSE="
if /i "%~1"=="--no-pause" set "NO_PAUSE=1"

echo ============================================================
echo   PDF Guard Remover - Windows x64 one-click package
echo ============================================================
echo.

rem Prefer standard Node.js installations over unrelated npm.exe files.
if exist "%LocalAppData%\Programs\nodejs\node.exe" set "PATH=%LocalAppData%\Programs\nodejs;%PATH%"
if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"

set "NPM_CMD=%ProgramFiles%\nodejs\npm.cmd"
if not exist "%NPM_CMD%" set "NPM_CMD=%LocalAppData%\Programs\nodejs\npm.cmd"
if not exist "%NPM_CMD%" (
  set "NPM_CMD="
  for /f "delims=" %%I in ('where npm.cmd 2^>nul') do if not defined NPM_CMD set "NPM_CMD=%%I"
)

if not defined NPM_CMD (
  echo [ERROR] Node.js npm.cmd was not found.
  echo Install 64-bit Node.js, then run this file again.
  goto :failed
)

if exist ".venv\Scripts\python.exe" (
  set "PYTHON_EXE=%CD%\.venv\Scripts\python.exe"
) else (
  set "PYTHON_EXE=%LocalAppData%\Programs\Python\Python312\python.exe"
  if not exist "%PYTHON_EXE%" (
    set "PYTHON_EXE="
    for /f "delims=" %%I in ('where python.exe 2^>nul') do if not defined PYTHON_EXE set "PYTHON_EXE=%%I"
  )
)

if not defined PYTHON_EXE (
  echo [ERROR] Python was not found.
  echo Install 64-bit Python 3.12, then run this file again.
  goto :failed
)

for %%I in ("%PYTHON_EXE%") do set "PYTHON_DIR=%%~dpI"
set "PATH=%PYTHON_DIR%;%PYTHON_DIR%Scripts;%PATH%"

"%PYTHON_EXE%" -c "import struct,sys; sys.exit(0 if struct.calcsize('P') == 8 else 1)" >nul 2>&1
if errorlevel 1 (
  echo [ERROR] The selected Python is not 64-bit:
  echo         %PYTHON_EXE%
  echo Install 64-bit Python 3.12 to build the x64 installer.
  goto :failed
)

echo [1/5] Checking Node.js dependencies...
call :node_dependencies_ready
if errorlevel 1 (
  echo       Dependencies are incomplete. Running npm install...
  call "%NPM_CMD%" install
  if errorlevel 1 goto :failed
  call :node_dependencies_ready
  if errorlevel 1 (
    echo [ERROR] Node.js dependencies are still incomplete after npm install.
    goto :failed
  )
) else (
  echo       Node.js dependencies are ready.
)

echo.
echo [2/5] Checking Python worker dependencies...
"%PYTHON_EXE%" -c "import fitz,pypdf,cryptography,numpy,cv2,onnxruntime,PyInstaller" >nul 2>&1
if errorlevel 1 (
  echo       Python dependencies are incomplete. Installing them now...
  "%PYTHON_EXE%" -m pip install -r requirements.txt pyinstaller
  if errorlevel 1 goto :failed
  "%PYTHON_EXE%" -c "import fitz,pypdf,cryptography,numpy,cv2,onnxruntime,PyInstaller" >nul 2>&1
  if errorlevel 1 (
    echo [ERROR] Python dependencies are still incomplete after installation.
    goto :failed
  )
) else (
  echo       Python dependencies are ready.
)

echo.
echo [3/5] Building the frontend...
call "%NPM_CMD%" run build
if errorlevel 1 goto :failed

echo.
echo [4/5] Building the Python worker...
echo       This step may take one or two minutes.
call "%NPM_CMD%" run build:worker
if errorlevel 1 goto :failed

echo.
echo [5/5] Creating the Windows x64 installer...
echo       Native Node.js rebuild is skipped because this project has no native Node modules.
set "BUILD_ATTEMPT=0"
:build_retry
set /a BUILD_ATTEMPT+=1
echo       Packaging attempt %BUILD_ATTEMPT% of 3...
call "node_modules\.bin\electron-builder.cmd" --win --x64 --publish never -c.npmRebuild=false -c.electronDist=node_modules/electron/dist
if not errorlevel 1 goto :build_complete
if %BUILD_ATTEMPT% GEQ 3 goto :failed
echo.
echo [WARN] Packaging failed, possibly because a download timed out.
echo        Retrying automatically in 5 seconds...
timeout /t 5 /nobreak >nul
goto :build_retry

:build_complete

for /f "usebackq delims=" %%V in (`node -p "require('./package.json').version"`) do set "APP_VERSION=%%V"
set "INSTALLER=%CD%\release\pdf-guard-remover-setup-%APP_VERSION%-x64.exe"

echo.
echo       Verifying installer...
if not exist "%INSTALLER%" (
  echo [ERROR] Packaging finished, but the expected installer was not found:
  echo         %INSTALLER%
  goto :failed
)

for %%I in ("%INSTALLER%") do set "INSTALLER_SIZE=%%~zI"
echo.
echo ============================================================
echo [SUCCESS] Windows x64 installer created.
echo Version : %APP_VERSION%
echo Size    : %INSTALLER_SIZE% bytes
echo File    : %INSTALLER%
echo ============================================================
echo.
if not defined NO_PAUSE start "" explorer.exe /select,"%INSTALLER%"
goto :end

:node_dependencies_ready
if not exist "node_modules\.bin\vite.cmd" exit /b 1
if not exist "node_modules\.bin\tsc.cmd" exit /b 1
if not exist "node_modules\.bin\electron-builder.cmd" exit /b 1
if not exist "node_modules\electron\package.json" exit /b 1
if not exist "node_modules\electron\dist\electron.exe" exit /b 1
if not exist "node_modules\three\package.json" exit /b 1
if not exist "node_modules\javascript-obfuscator\package.json" exit /b 1
if not exist "node_modules\@electron\fuses\package.json" exit /b 1
exit /b 0

:failed
echo.
echo ============================================================
echo [ERROR] Packaging failed. Review the messages above.
echo ============================================================
set "PACK_EXIT=1"

:end
if not defined NO_PAUSE pause
if defined PACK_EXIT exit /b %PACK_EXIT%
endlocal
exit /b 0
