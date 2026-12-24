# 表情包压缩：把 assets/stickers 里的大图缩到能用的尺寸
#
# 为什么需要：
#   一张 1536×1536 的 png 有 2MB，模型用 sticker_look 看一眼，base64 后 2.7MB 全塞进上下文，
#   两三 k token 进去就出不来；发出去那一趟也要把这几 MB 走一遍 OneBot。
#   QQ 表情本来显示就小，缩到 512 长边肉眼几乎没差。
#
# 用什么压：本机 .NET 的 System.Drawing（Windows 自带，不联网、不装依赖）。
#
# 三个刻意的取舍：
#   1. 保持原扩展名，不把 png 转成 jpg。表情包多是透明底，转 jpg 会在深色聊天背景上出现白方块；
#      而且改了扩展名，同一张表情会在列表里出现两次（png 一次、jpg 一次）。
#   2. 动图 gif 一律不碰。GDI+ 缩放只保留第一帧，等于把动图压成静图。
#   3. 压完不比原来小就保留原图，白折腾一次没意义。
#
# 用法：
#   .\tools\compress-stickers.ps1                按默认(长边 512)压一遍
#   .\tools\compress-stickers.ps1 -MaxSide 320   再小一点
#   .\tools\compress-stickers.ps1 -DryRun        只报告，不改文件
#
# 原图会备份到 assets\stickers-orig\（同名已存在就不覆盖）；要回滚就从那里拷回来。

param(
    [int]$MaxSide = 512,
    [string]$Dir = "",
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$root = Split-Path -Parent $PSScriptRoot
if (-not $Dir) { $Dir = Join-Path $root 'assets\stickers' }
if (-not (Test-Path $Dir)) { throw "找不到表情目录：$Dir" }

$origDir = Join-Path $root 'assets\stickers-orig'
$exts = @('.png', '.jpg', '.jpeg')
$skip = @('.gif')

$done = 0
$saved = 0

Get-ChildItem -LiteralPath $Dir -File | ForEach-Object {
    $file = $_
    $ext = $file.Extension.ToLower()
    if ($skip -contains $ext) {
        Write-Host ("跳过（动图，不能缩）: {0}  {1:N0}KB" -f $file.Name, ($file.Length / 1KB)) -ForegroundColor DarkGray
        return
    }
    if ($exts -notcontains $ext) { return }

    try {
        $img = [System.Drawing.Image]::FromFile($file.FullName)
    } catch {
        Write-Host ("打不开，跳过: {0}" -f $file.Name) -ForegroundColor Yellow
        return
    }

    $ow = $img.Width
    $oh = $img.Height
    $oldBytes = $file.Length
    $tmp = $null
    $bmp = $null

    try {
        $longSide = [Math]::Max($ow, $oh)
        $needsResize = $longSide -gt $MaxSide

        if (-not $needsResize -and $oldBytes -lt 300KB) {
            Write-Host ("够小，不动: {0}  {1}×{2}  {3:N0}KB" -f $file.Name, $ow, $oh, ($oldBytes / 1KB)) -ForegroundColor DarkGray
            return
        }

        $ratio = if ($needsResize) { $MaxSide / $longSide } else { 1.0 }
        $w = [int][Math]::Round($ow * $ratio)
        $h = [int][Math]::Round($oh * $ratio)
        if ($w -lt 1) { $w = 1 }
        if ($h -lt 1) { $h = 1 }

        if ($DryRun) {
            Write-Host ("会缩: {0}  {1}×{2} {3:N0}KB → {4}×{5}" -f $file.Name, $ow, $oh, ($oldBytes / 1KB), $w, $h) -ForegroundColor Cyan
            return
        }

        # 缩图必须新建 32bpp 位图：直接在大图上画会吃掉原图，也保不住透明通道。
        $bmp = New-Object System.Drawing.Bitmap $w, $h, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        try {
            $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
            $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
            $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
            $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
            $g.DrawImage($img, 0, 0, $w, $h)
        } finally {
            $g.Dispose()
        }

        # 先写临时文件量体积。原格式照存，只在缩完仍超 300KB 时退一步用 jpg
        # （仅限本来就不透明的那种，透明底转 jpg 会变白块）。
        $hasAlpha = ($img.PixelFormat.ToString() -match 'Alpha')
        $outExt = $ext
        $tmp = Join-Path $Dir ("__compressing__" + [System.IO.Path]::GetFileNameWithoutExtension($file.Name))
        if ($ext -eq '.png') {
            $bmp.Save($tmp, [System.Drawing.Imaging.ImageFormat]::Png)
        } else {
            $enc = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
            $ps = New-Object System.Drawing.Imaging.EncoderParameters 1
            $ps.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), ([long]82)
            $bmp.Save($tmp, $enc, $ps)
            $ps.Dispose()
        }

        $newSize = (Get-Item -LiteralPath $tmp).Length
        if ($newSize -ge $oldBytes) {
            Remove-Item -LiteralPath $tmp -Force
            Write-Host ("压完没变小，保留原图: {0}" -f $file.Name) -ForegroundColor Yellow
            return
        }
        $tmp = $tmp  # 留给下半段用
    } finally {
        if ($bmp) { $bmp.Dispose() }
        $img.Dispose()
    }

    # 文件句柄已经释放，这里才能动真格。
    $target = $file.FullName
    if (-not (Test-Path $origDir)) { New-Item -ItemType Directory -Path $origDir | Out-Null }
    $bak = Join-Path $origDir $file.Name
    if (-not (Test-Path -LiteralPath $bak)) { Copy-Item -LiteralPath $file.FullName -Destination $bak }

    if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Force }
    Move-Item -LiteralPath $tmp -Destination $target -Force

    $newSize = (Get-Item -LiteralPath $target).Length
    Write-Host ("压好: {0}  {1}×{2} {3:N0}KB → {4:N0}KB" -f $file.Name, $ow, $oh, ($oldBytes / 1KB), ($newSize / 1KB)) -ForegroundColor Green
    $script:done += 1
    $script:saved += ($oldBytes - $newSize)
}

# 上次中途被打断留下的临时文件，顺手清掉。
Get-ChildItem -LiteralPath $Dir -File -Filter '__compressing__*' | Remove-Item -Force

Write-Host ''
if ($DryRun) {
    Write-Host '（试运行，没有改任何文件）' -ForegroundColor Yellow
} else {
    Write-Host ("完成：压了 {0} 张，省下 {1:N0}KB。原图在 {2}" -f $done, ($saved / 1KB), $origDir) -ForegroundColor Green
}
