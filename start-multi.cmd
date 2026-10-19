@echo off
setlocal
pushd "%~dp0"
if errorlevel 1 exit /b 1

where node.exe >nul 2>&1
if errorlevel 1 (
  echo Node.js was not found. Install Node.js 22 or later and try again.
  popd
  pause
  exit /b 1
)

if not exist "dist\src\cli.js" (
  echo Build output is missing. Run npm.cmd install and npm.cmd run build first.
  popd
  pause
  exit /b 1
)

node.exe "dist\src\cli.js" "examples\WORKFLOW.github-multi.md" %*
set "symphonyExitCode=%ERRORLEVEL%"
popd
if not "%symphonyExitCode%"=="0" pause
exit /b %symphonyExitCode%
