@echo off
setlocal
chcp 65001 >nul
title PDF Guard Remover Activation Key Generator

set "KEYGEN_UI_EXE=%~dp0build\activation-keygen-ui\PDF-Guard-Remover-Keygen.exe"
set "KEYGEN_EXE=%~dp0build\activation-key-generator.exe"
set "NODE_CMD=%ProgramFiles%\nodejs\node.exe"
if not exist "%NODE_CMD%" set "NODE_CMD=node"

echo.
set "MACHINE_CODE=%~1"
if "%MACHINE_CODE%"=="" if exist "%KEYGEN_UI_EXE%" (
  start "" "%KEYGEN_UI_EXE%"
  exit /b 0
)
if "%MACHINE_CODE%"=="" set /p "MACHINE_CODE=Input buyer machine code: "
if "%MACHINE_CODE%"=="" (
  echo Machine code is required.
  pause
  exit /b 1
)

echo.
if exist "%KEYGEN_EXE%" (
  "%KEYGEN_EXE%" "%MACHINE_CODE%"
) else (
  "%NODE_CMD%" "%~dp0tools\activation-key-generator.cjs" "%MACHINE_CODE%"
)
if errorlevel 1 (
  echo.
  echo Activation key generation failed.
)

echo.
pause
