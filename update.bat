@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
cd /d "%~dp0"
title 月白chat 更新

where git >nul 2>nul
if errorlevel 1 goto no_git

if not exist ".git" goto not_git_repo

echo.
echo  [1/3] 正在从 GitHub 拉取最新代码...
echo  （你的 config.json、roles、state、记忆库和手账数据都在本地忽略列表里，不会被覆盖）
echo.

set "PKG_BEFORE="
for /f "tokens=1" %%H in ('certutil -hashfile package.json SHA256 2^>nul ^| findstr /r "^[0-9a-fA-F][0-9a-fA-F]*$"') do (
  if not defined PKG_BEFORE set "PKG_BEFORE=%%H"
)

git pull --ff-only
if errorlevel 1 goto pull_failed

set "PKG_AFTER="
for /f "tokens=1" %%H in ('certutil -hashfile package.json SHA256 2^>nul ^| findstr /r "^[0-9a-fA-F][0-9a-fA-F]*$"') do (
  if not defined PKG_AFTER set "PKG_AFTER=%%H"
)

echo.
if not "!PKG_BEFORE!"=="!PKG_AFTER!" (
  echo  [2/3] 检测到 package.json 有变化，正在更新依赖...
  call npm install
  if errorlevel 1 goto npm_failed
) else (
  echo  [2/3] 依赖无变化，跳过 npm install。
)

echo.
set "DSH_DIR=%USERPROFILE%\.dsh\plugins\yuebai-presets"
if exist "%DSH_DIR%" (
  echo  [3/3] 同步 dsh-plugin 守卫脚本到 %DSH_DIR% ...
  for %%F in (dsh-plugin\*.mjs) do (
    copy /Y "%%F" "%DSH_DIR%\" >nul
  )
  echo        已同步（不会动你的 presets\ 角色预设目录）。
) else (
  echo  [3/3] 未检测到 %DSH_DIR%，跳过 dsh 插件同步。
)

echo.
echo  ============================================
echo   更新完成！
echo   - 请在控制台「控制」页重启桥，并重启控制台窗口。
echo   - 若更新日志提到 MCP 或 dsh 守卫有改动，请顺手重启一次 DSH。
echo  ============================================
echo.
pause
exit /b 0

:no_git
echo.
echo  未检测到 Git。
echo  - 若你是直接下载 ZIP 解压的：先关闭正在运行的桥和控制台，
echo    重新下载最新 ZIP 直接解压覆盖到当前文件夹即可（不会覆盖你的配置、角色卡和记忆数据）。
echo.
pause
exit /b 1

:not_git_repo
echo.
echo  当前目录不是 git clone 下来的仓库（没有 .git 目录）。
echo  - 先关闭正在运行的桥和控制台，下载最新 ZIP 直接解压覆盖到当前文件夹即可
echo    （仓库不含 config.json / roles / state / plugins/*/data，你的个人数据会完整保留）。
echo  - 以后想一键更新，建议用 git clone 下载。
echo.
pause
exit /b 1

:pull_failed
echo.
echo  git pull 失败：可能是网络连不上 GitHub，或你本地改过源码文件导致冲突。
echo  请看上面的报错信息处理后再重试。
echo.
pause
exit /b 1

:npm_failed
echo.
echo  npm install 失败，请检查网络或 Node 环境后手动运行 npm install。
echo.
pause
exit /b 1
