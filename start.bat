@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 月白chat

where node >nul 2>nul
if errorlevel 1 goto no_node

if not exist "state\guard.pid" goto launch
set /p pid=<state\guard.pid
if "%pid%"=="" goto launch
rem The pid file outlives a hard kill (the exit handler never runs when the
rem process is terminated from outside), so check whether that PID is alive.
rem Without this the window would claim "already running" for a dead bridge and
rem you would close it thinking everything was fine.
tasklist /FI "PID eq %pid%" /NH 2>nul | find "%pid%" >nul
if errorlevel 1 goto stale

echo.
echo  月白chat is already running (PID %pid%).
echo.
echo    R = restart it
echo    S = stop it
echo    anything else, or just Enter = close this window and leave it running
echo.
set "act="
set /p act="Your choice: "
if /i "%act%"=="r" goto relaunch
if /i "%act%"=="s" goto stopit
echo.
echo Leaving it running. Bye.
ping -n 2 127.0.0.1 >nul
exit /b 0

:relaunch
echo Stopping PID %pid% ...
taskkill /PID %pid% /T /F >nul 2>nul
ping -n 3 127.0.0.1 >nul
goto launch

:stopit
echo Stopping PID %pid% ...
taskkill /PID %pid% /T /F >nul 2>nul
ping -n 3 127.0.0.1 >nul
echo Stopped.
echo.
pause
exit /b 0

:stale
echo Removing stale state\guard.pid - PID %pid% is not running.
del "state\guard.pid" >nul 2>nul

:launch
echo.
echo  月白chat bridge starting (guard mode)...
echo.
node src/guard.js
set "code=%errorlevel%"
echo.
if "%code%"=="0" goto normal
if "%code%"=="2" goto already
goto failed

:already
echo Another 月白chat is already running in another window.
echo Close that window, or run this file again and choose R to restart.
echo.
pause
exit /b 2

:normal
echo Bridge stopped normally.
echo.
pause
exit /b 0

:failed
echo Bridge stopped with code %code%.
echo The real error is above - read it, fix it, then run this file again.
echo.
pause
exit /b %code%

:no_node
echo.
echo ERROR: Node.js was not found in PATH.
echo    Install Node.js 22.13 or newer from https://nodejs.org/ ,
echo    open a NEW window, and run this file again.
echo.
pause
exit /b 1
