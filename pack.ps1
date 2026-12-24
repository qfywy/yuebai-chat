# 把开发目录同步到 dist\yuebai-chat 便携版
#
# 用法：
#   .\pack.ps1            同步源码 + 配置，重编译启动器
#   .\pack.ps1 -NoBuild   只同步，不重编译（改的是纯 js 时够用）
#
# 注意：dist\yuebai-chat\state\ 里是便携版自己的运行时数据，这个脚本不碰它。

param(
    [switch]$NoBuild
)

$ErrorActionPreference = 'Stop'
$src = $PSScriptRoot
$dst = Join-Path $src 'dist\yuebai-chat'

if (-not (Test-Path $dst)) {
    throw "找不到 $dst —— 便携版目录被删了？"
}

Write-Host '同步 src ...' -ForegroundColor Cyan
& robocopy "$src\src" "$dst\src" /MIR /NJH /NJS /NDL /NP /NFL | Out-Null
if ($LASTEXITCODE -ge 8) {
    throw "robocopy 同步失败，退出码 $LASTEXITCODE"
}

Write-Host '同步 config.json ...' -ForegroundColor Cyan
Copy-Item "$src\config.json" "$dst\config.json" -Force

Write-Host '同步 package.json ...' -ForegroundColor Cyan
Copy-Item "$src\package.json" "$dst\package.json" -Force

Write-Host '同步 README.md ...' -ForegroundColor Cyan
Copy-Item "$src\README.md" "$dst\README.md" -Force

# 插件代码 / 清单 / 前端面板同步过去；各插件自己的 data/ 是实机数据，不覆盖也不删除。
Write-Host '同步 plugins（跳过 data）...' -ForegroundColor Cyan
& robocopy "$src\plugins" "$dst\plugins" /E /XD data /NJH /NJS /NDL /NP /NFL | Out-Null
if ($LASTEXITCODE -ge 8) {
    throw "robocopy 同步 plugins 失败，退出码 $LASTEXITCODE"
}

# 桌面壳源码、图标与 WebView2 运行文件从仓库 desktop/ 同步到便携版根目录。
Write-Host '同步 desktop（壳子源码 / 图标 / WebView2 文件）...' -ForegroundColor Cyan
& robocopy "$src\desktop" "$dst" /E /NJH /NJS /NDL /NP /NFL | Out-Null
if ($LASTEXITCODE -ge 8) {
    throw "robocopy 同步 desktop 失败，退出码 $LASTEXITCODE"
}

# assets 是用户数据（表情、图片），只增不删 —— 用 /MIR 会把便携版里自己加的表情清掉。
Write-Host '同步 assets（只增不删）...' -ForegroundColor Cyan
& robocopy "$src\assets" "$dst\assets" /E /NJH /NJS /NDL /NP /NFL | Out-Null
if ($LASTEXITCODE -ge 8) {
    throw "robocopy 同步 assets 失败，退出码 $LASTEXITCODE"
}

# 运维小脚本：便携版里也要能直接压表情，不然还得回开发目录跑。
if (Test-Path "$src\tools") {
    Write-Host '同步 tools ...' -ForegroundColor Cyan
    & robocopy "$src\tools" "$dst\tools" /MIR /NJH /NJS /NDL /NP /NFL | Out-Null
    if ($LASTEXITCODE -ge 8) {
        throw "robocopy 同步 tools 失败，退出码 $LASTEXITCODE"
    }
}

# 便携版要自带解释器：换台机器没装 Node 也能跑（shell.cs 启动服务、dsh 拉 MCP 都用它）。
# 已经有一份就不搬 —— 90MB 每次白拷没意义；要换版本就删掉它再跑一遍。
Write-Host '同步 runtime\node.exe ...' -ForegroundColor Cyan
$nodeDst = Join-Path $dst 'runtime\node.exe'
if (Test-Path $nodeDst) {
    Write-Host '  已存在，跳过（要换版本先删掉它）'
} else {
    $nodeSrc = (Get-Command node -ErrorAction SilentlyContinue).Source
    if (-not $nodeSrc) { throw '找不到 node.exe 可拷进 runtime：先装 Node，或手工放一份到 runtime\' }
    New-Item -ItemType Directory -Force -Path (Join-Path $dst 'runtime') | Out-Null
    Copy-Item $nodeSrc $nodeDst -Force
    Write-Host "  从 $nodeSrc 复制"
}

# 让 dsh 的 MCP 条目指对当前这份 dist —— dist 搬到哪都自己认路，不用手改 cordis。
# 失败不中断打包：dsh 可能没装这个 profile，那只是这一台机器用不上。
Write-Host '同步 dsh 的 MCP 配置 ...' -ForegroundColor Cyan
$setup = Join-Path $dst 'tools\setup-dsh.mjs'
if ((Test-Path $setup) -and (Test-Path (Join-Path $dst 'runtime\node.exe'))) {
    & (Join-Path $dst 'runtime\node.exe') $setup
    if ($LASTEXITCODE -ne 0) {
        Write-Host '  ⚠️ 没写成功，dsh 里的 MCP 路径需要手工确认' -ForegroundColor Yellow
    }
} else {
    Write-Host '  跳过：缺 tools\setup-dsh.mjs 或 runtime\node.exe' -ForegroundColor Yellow
}

if (-not $NoBuild) {
    Write-Host '重编译启动器 ...' -ForegroundColor Cyan
    $csc = "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
    Push-Location $dst
    try {
        & $csc /nologo /target:winexe /codepage:65001 /win32icon:app.ico /out:yuebai-chat.exe shell.cs /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:Microsoft.Web.WebView2.WinForms.dll /r:Microsoft.Web.WebView2.Core.dll
        if ($LASTEXITCODE -ne 0) { throw "启动器编译失败" }
    } finally {
        Pop-Location
    }
}

Write-Host ''
Write-Host "完成。便携版位置：$dst" -ForegroundColor Green
Write-Host '注意：dist 里的进程要重启才会用上新代码。' -ForegroundColor Yellow
