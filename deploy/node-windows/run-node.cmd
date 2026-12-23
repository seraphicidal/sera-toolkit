@echo off
set "HERE=%~dp0"
if not defined REPO if exist "%HERE%repo.path" set /p REPO=<"%HERE%repo.path"
if not defined REPO for %%I in ("%~dp0..\..") do if exist "%%~fI\package.json" set "REPO=%%~fI"
if not defined NODE for /f "delims=" %%N in ('where node.exe 2^>nul') do if not defined NODE set "NODE=%%N"
if not defined NODE set "NODE=C:\Program Files\nodejs\node.exe"
set "LOG=%HERE%node.log"

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%HERE%kill-orphans.ps1" >nul 2>&1

if exist "%LOG%" move /y "%LOG%" "%LOG%.old" >nul
if exist "%HERE%ytdlp-update.log" move /y "%HERE%ytdlp-update.log" "%HERE%ytdlp-update.log.old" >nul

if not defined REPO (
  echo [%date% %time%] REPO path could not be resolved>> "%LOG%"
  exit /b 1
)
cd /d "%REPO%" || exit /b 1

if not exist ".env.node.local" (
  echo [%date% %time%] missing .env.node.local in %REPO%>> "%LOG%"
  exit /b 1
)

if not exist "apps\extractor\dist\index.js" (
  echo [%date% %time%] building extraction node>> "%LOG%"
  call npm.cmd run build:node >> "%LOG%" 2>&1
)

start "" /b cmd /d /c ""%HERE%refresh-ytdlp.cmd" startup"

:loop
echo [%date% %time%] starting extraction node>> "%LOG%"
"%NODE%" --env-file=.env.node.local apps\extractor\dist\index.js >> "%LOG%" 2>&1
echo [%date% %time%] node exited with code %errorlevel%; restarting in 15 seconds>> "%LOG%"
ping -n 16 127.0.0.1 >nul
goto loop
