@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 月白chat Console

where node >nul 2>nul
if errorlevel 1 goto no_node

echo.
echo  月白chat Console starting...
echo.
node src/console/main.js
set "code=%errorlevel%"
echo.
echo Console stopped (code %code%).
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
