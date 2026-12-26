# AU 字幕助手 · 安装脚本（目录联接 / Junction 直链版 v1.4.0）
# 注意：本文件必须保存为「UTF-8 带 BOM」，否则 PowerShell 5.1 会把中文当 ANSI 读取导致乱码。
# 与 PR-Subtitle-1.7.0 一致：CEP 扩展目录只是指向源码目录的目录联接，
# 修改 C:\Adobe\AU-Subtitle-1.4.0\panel\ 下的文件直接生效，无需重新复制安装。
# 用法：右键「使用 PowerShell 运行」，或双击 install.bat

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$src = Join-Path $root 'panel'
$appData = if ($env:APPDATA) { $env:APPDATA } else { [Environment]::GetFolderPath('ApplicationData') }
$dest = Join-Path $appData 'Adobe\CEP\extensions\com.dsh.ausubtitle'

Write-Host ''
Write-Host '=== AU 字幕助手 v1.4.0 · 安装（目录联接） ===' -ForegroundColor Cyan

if ($root -notmatch '^[\x20-\x7E]+$') {
    Write-Host '[警告] 插件路径含中文或非 ASCII 字符，建议放在纯英文路径下：' -ForegroundColor Yellow
    Write-Host "       $root" -ForegroundColor Yellow
}

# 1) 写入 root.js（告诉面板源码所在的真实根目录）
if (-not (Test-Path (Join-Path $src 'index.html'))) {
    Write-Host "[错误] 找不到面板文件: $src\index.html" -ForegroundColor Red
    exit 1
}
$jsRoot = $root.Replace('\', '/')
$line = 'window.AU_ROOT = "' + $jsRoot + '";' + [Environment]::NewLine
[System.IO.File]::WriteAllText((Join-Path $src 'js\root.js'), $line, (New-Object System.Text.UTF8Encoding($false)))
Write-Host "[1/4] 已写入安装路径: $jsRoot"

# 2) CEP 调试模式
foreach ($v in 9..28) {
    $key = "HKCU:\Software\Adobe\CSXS.$v"
    if (-not (Test-Path $key)) { New-Item -Path $key -Force | Out-Null }
    New-ItemProperty -Path $key -Name PlayerDebugMode -Value '1' -PropertyType String -Force | Out-Null
}
Write-Host '[2/4] 已开启 CEP 调试模式 (CSXS.9 - CSXS.28)'

# 3) 把 CEP 扩展目录建立为指向 panel\ 的目录联接（不再复制文件）
if (Test-Path $dest) {
    $item = Get-Item $dest -Force
    try {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            # 只删联接本身，绝不进入目标目录删源码
            [System.IO.Directory]::Delete($dest, $false)
        } else {
            # 旧版复制安装留下的真实目录
            Remove-Item -LiteralPath $dest -Recurse -Force
        }
    } catch {
        Write-Host '[错误] 旧面板正被 Audition 占用，请先完全退出 Audition 再运行本脚本。' -ForegroundColor Red
        Write-Host $_.Exception.Message -ForegroundColor Red
        exit 1
    }
}
$extParent = Split-Path -Parent $dest
if (-not (Test-Path $extParent)) { New-Item -ItemType Directory -Path $extParent -Force | Out-Null }
New-Item -ItemType Junction -Path $dest -Target $src | Out-Null
Write-Host "[3/4] 已建立目录联接（扩展 -> panel）："
Write-Host "       $dest"
Write-Host "       -> $src"

# 4) 输出目录
$out = Join-Path $root 'out'
New-Item -ItemType Directory -Path $out -Force | Out-Null
Write-Host "[4/4] 输出目录: $out"

Write-Host ''
Write-Host '安装完成！以后直接修改本目录 panel\ 下的文件即可实时生效（界面文件改完在面板菜单里重载/重开扩展）。' -ForegroundColor Green
Write-Host '首次使用请在 Audition 中打开：窗口 > 扩展 > AU 字幕助手，并在面板「设置」里确认语音识别模型包目录。' -ForegroundColor Gray
Write-Host ''
