$ErrorActionPreference = 'Stop'
$appData = if ($env:APPDATA) { $env:APPDATA } else { [Environment]::GetFolderPath('ApplicationData') }
$dest = Join-Path $appData 'Adobe\CEP\extensions\com.dsh.ausubtitle'
if (Test-Path $dest) {
    $item = Get-Item $dest -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        [System.IO.Directory]::Delete($dest, $false)
        Write-Host "Junction removed (source files kept): $dest" -ForegroundColor Green
    } else {
        Remove-Item -LiteralPath $dest -Recurse -Force
        Write-Host "Panel folder removed: $dest" -ForegroundColor Green
    }
} else {
    Write-Host 'Panel not installed.'
}
