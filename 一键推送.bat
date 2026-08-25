@echo off
setlocal EnableExtensions EnableDelayedExpansion
cd /d "%~dp0"
title PDF Guard Remover - GitHub Release Publisher

echo ============================================================
echo   PDF Guard Remover - Commit and publish to GitHub
echo ============================================================
echo.
echo This script only uses the configured GitHub origin remote.
echo It does not access or update GitCode.
echo.

where git.exe >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Git was not found in PATH.
  goto :failed
)
where node.exe >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js was not found in PATH.
  goto :failed
)

for /f "delims=" %%V in ('node -p "require('./package.json').version"') do set "APP_VERSION=%%V"
if not defined APP_VERSION (
  echo [ERROR] Could not read package.json version.
  goto :failed
)
set "TAG=v%APP_VERSION%"

for /f "delims=" %%R in ('git remote get-url origin 2^>nul') do set "ORIGIN_URL=%%R"
if not defined ORIGIN_URL (
  echo [ERROR] Git remote 'origin' is not configured.
  goto :failed
)
echo %ORIGIN_URL% | findstr /i "github.com" >nul
if errorlevel 1 (
  echo [ERROR] The origin remote is not a GitHub URL:
  echo         %ORIGIN_URL%
  goto :failed
)
echo Remote: %ORIGIN_URL%
echo Version: %APP_VERSION%
echo.

for /f "delims=" %%B in ('git branch --show-current') do set "BRANCH=%%B"
if /i not "%BRANCH%"=="main" (
  echo [ERROR] Current branch is "%BRANCH%". Switch to main before publishing.
  goto :failed
)

git diff --quiet -- index.html
if errorlevel 1 (
  echo [INFO] Ignoring index.html-only line-ending changes.
)

echo [1/5] Checking required local validation...
call npm run lint
if errorlevel 1 goto :failed
call npm run build
if errorlevel 1 goto :failed

echo.
echo [2/5] Checking whether tag %TAG% already exists...
git rev-parse -q --verify "refs/tags/%TAG%" >nul 2>&1
if not errorlevel 1 (
  echo [ERROR] Local tag %TAG% already exists. Increase package.json version before publishing again.
  goto :failed
)
git ls-remote --exit-code --tags origin "refs/tags/%TAG%" >nul 2>&1
if not errorlevel 1 (
  echo [ERROR] Remote tag %TAG% already exists. Increase package.json version before publishing again.
  goto :failed
)

echo.
echo [3/5] Staging current source changes...
git add -A
rem Keep generated/user files and the known line-ending-only file out of the commit.
git reset -- index.html >nul 2>&1
git reset -- output/ >nul 2>&1
git diff --cached --check
if errorlevel 1 goto :failed
git diff --cached --quiet
if not errorlevel 1 (
  echo [ERROR] No staged source changes found.
  goto :failed
)
git diff --cached --stat

echo.
echo [4/5] Creating commit...
git commit -m "release: %TAG%"
if errorlevel 1 goto :failed

echo.
echo [5/5] Pushing main and %TAG% to GitHub...
git push origin main
if errorlevel 1 goto :failed
git tag -a "%TAG%" -m "PDF Guard Remover %TAG%"
if errorlevel 1 goto :failed
git push origin "%TAG%"
if errorlevel 1 goto :failed

echo.
echo ============================================================
echo [SUCCESS] Published %TAG% to GitHub.
echo GitHub Actions should now start the release builds.
echo ============================================================
goto :end

:failed
echo.
echo ============================================================
echo [ERROR] Publish failed. No GitCode operation was performed.
echo Review the messages above before trying again.
echo ============================================================
set "EXIT_CODE=1"

:end
pause
if defined EXIT_CODE exit /b %EXIT_CODE%
endlocal
exit /b 0
