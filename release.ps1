# 打一份干净的 Windows 便携版 Release 压缩包（不含任何个人配置 / 聊天记录 / 角色卡 / 数据库）。
#
# 用法：
#   .\release.ps1
#
# 产出：dist\release\yuebai-chat-v<version>-win-x64.zip
# 小白用户下载后解压，双击 yuebai-chat.exe 即可运行（无需提前安装 Node 或 Git）。
# 升级时退出程序、直接解压覆盖到原文件夹，个人数据不会被覆盖。

param(
    [string]$OutDir = ''
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$pkg = Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json
$version = if ($pkg.version) { $pkg.version } else { '0.1.0' }

$releaseRoot = if ($OutDir) { $OutDir } else { Join-Path $root 'dist\release' }
$stageName = "yuebai-chat-v$version-win-x64"
$stage = Join-Path $releaseRoot $stageName
$zipPath = Join-Path $releaseRoot "$stageName.zip"

if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
New-Item -ItemType Directory -Force -Path $stage | Out-Null

function Copy-Tree($from, $to, [string[]]$extraArgs = @()) {
    if (-not (Test-Path $from)) { return }
    New-Item -ItemType Directory -Force -Path $to | Out-Null
    & robocopy $from $to /E /NJH /NJS /NDL /NP /NFL @extraArgs | Out-Null
    if ($LASTEXITCODE -ge 8) {
        throw "robocopy 失败（$from -> $to），退出码 $LASTEXITCODE"
    }
}

Write-Host "[1/6] 复制源码与资源..." -ForegroundColor Cyan
Copy-Tree (Join-Path $root 'src') (Join-Path $stage 'src') @('/XF', '*.bak-*', '*.log')
Copy-Tree (Join-Path $root 'plugins') (Join-Path $stage 'plugins') @('/XD', 'store', '/XF', '*.db', '*.db-shm', '*.db-wal', '*.sqlite', '*.sqlite3', '*.bak-*', '*.log')
# 清理 plugins/*/data/ 下可能残留的运行期 json（保留 zh-dict.txt 等静态资源）
Get-ChildItem (Join-Path $stage 'plugins') -Recurse -File -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -match '\\data\\.*\.json$' } |
    Remove-Item -Force
Copy-Tree (Join-Path $root 'tools') (Join-Path $stage 'tools') @('/XF', '*.bak-*')
Copy-Tree (Join-Path $root 'examples') (Join-Path $stage 'examples')
Copy-Tree (Join-Path $root 'dsh-plugin') (Join-Path $stage 'dsh-plugin') @('/XF', '*.bak-*', '_restrict.log')

# 空白表情占位目录
$stickerDir = Join-Path $stage 'assets\stickers'
New-Item -ItemType Directory -Force -Path $stickerDir | Out-Null
$gitkeep = Join-Path $root 'assets\stickers\.gitkeep'
if (Test-Path $gitkeep) { Copy-Item $gitkeep $stickerDir -Force }

# 根目录文件（绝对不复制 config.json）
foreach ($f in @('config.example.json', 'package.json', 'package-lock.json', 'LICENSE', 'README.md', 'console.bat', 'start.bat')) {
    $p = Join-Path $root $f
    if (Test-Path $p) { Copy-Item $p $stage -Force }
}

Write-Host "[2/6] 复制 node_modules（免用户 npm install）..." -ForegroundColor Cyan
Copy-Tree (Join-Path $root 'node_modules') (Join-Path $stage 'node_modules')

Write-Host "[3/6] 准备 runtime\node.exe（免用户装 Node）..." -ForegroundColor Cyan
$nodeCandidates = @(
    (Join-Path $root 'dist\yuebai-chat\runtime\node.exe'),
    (Get-Command node -ErrorAction SilentlyContinue).Source
)
$nodeSrc = $nodeCandidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $nodeSrc) { throw '找不到 node.exe' }
$runtimeDir = Join-Path $stage 'runtime'
New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null
Copy-Item $nodeSrc (Join-Path $runtimeDir 'node.exe') -Force

Write-Host "[4/6] 编译桌面壳 yuebai-chat.exe..." -ForegroundColor Cyan
Copy-Tree (Join-Path $root 'desktop') (Join-Path $stage 'desktop')
foreach ($f in @('Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll', 'app.ico', 'app-icon-unread.ico')) {
    $src = Join-Path $root "desktop\$f"
    if (Test-Path $src) { Copy-Item $src $stage -Force }
}
$csc = "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) { throw "找不到 .NET 编译器：$csc" }
Push-Location $stage
try {
    & $csc /nologo /target:winexe /codepage:65001 /win32icon:app.ico /out:yuebai-chat.exe desktop\shell.cs /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:Microsoft.Web.WebView2.WinForms.dll /r:Microsoft.Web.WebView2.Core.dll
    if ($LASTEXITCODE -ne 0) { throw "编译 yuebai-chat.exe 失败" }
} finally {
    Pop-Location
}

Write-Host "[5/6] 安全体检（确认不含个人数据）..." -ForegroundColor Cyan
$forbidden = @(
    'config.json',
    'state',
    'roles',
    'assets\stickers.json'
)
foreach ($rel in $forbidden) {
    $check = Join-Path $stage $rel
    if (Test-Path $check) {
        throw "安全检查失败：打包目录里意外出现了 $rel"
    }
}
$badFiles = Get-ChildItem $stage -Recurse -File -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '\.(db|db-shm|db-wal|sqlite|sqlite3|log)$|\.bak-' }
if ($badFiles) {
    $names = ($badFiles | Select-Object -First 5 -ExpandProperty FullName) -join "`n  "
    throw "安全检查失败：打包目录里意外出现了运行数据或备份文件：`n  $names"
}

Write-Host "[6/6] 压缩成 ZIP..." -ForegroundColor Cyan
Compress-Archive -Path $stage -DestinationPath $zipPath -CompressionLevel Optimal
Remove-Item $stage -Recurse -Force

$sizeMB = [math]::Round((Get-Item $zipPath).Length / 1MB, 1)
Write-Host ""
Write-Host "打包完成：$zipPath（$sizeMB MB）" -ForegroundColor Green
Write-Host "上传到 GitHub → Releases → Create a new release → 拖进去发布即可。" -ForegroundColor Yellow
