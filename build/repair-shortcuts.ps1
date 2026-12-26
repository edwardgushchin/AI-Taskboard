param([string] $App, [string] $Menu, [string] $Desktop, [string] $AppId)

$ErrorActionPreference = 'Stop'
$shell = New-Object -ComObject Shell.Application
$wsh = New-Object -ComObject WScript.Shell
$directory = Split-Path -LiteralPath $App
$failed = $false
foreach ($path in $Menu, $Desktop) {
    try {
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
            continue
        }
        $file = Get-Item -LiteralPath $path
        if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            continue
        }
        $item = $shell.NameSpace($file.DirectoryName).ParseName($file.Name)
        if ($item.ExtendedProperty('System.AppUserModel.ID') -ne $AppId) {
            continue
        }
        $link = $wsh.CreateShortcut($path)
        if ($link.Arguments -or [IO.Path]::GetFileName($link.TargetPath) -ne [IO.Path]::GetFileName($App)) {
            continue
        }
        # Keep custom icons and working folders. Windows can retarget just the EXE.
        $oldDirectory = Split-Path -LiteralPath $link.TargetPath
        $icon = $link.IconLocation -replace ',\s*0$', ''
        $repairIcon = $icon -ne $App -and (!$icon -or [IO.Path]::GetFileName($icon) -eq [IO.Path]::GetFileName($App))
        $working = $link.WorkingDirectory
        $repairWorking = $working -ne $directory -and (!$working -or $working -eq $oldDirectory -or
            $working -match '\\win(?:-arm64|-ia32)?-unpacked\\?$')
        if ($link.TargetPath -eq $App -and !$repairWorking -and !$repairIcon) {
            continue
        }
        $link.TargetPath = $App
        if ($repairWorking) {
            $link.WorkingDirectory = $directory
        }
        if ($repairIcon) {
            $link.IconLocation = "$App,0"
        }
        $link.Save()
    } catch {
        Write-Warning $_
        $failed = $true
    }
}
if ($failed) {
    exit 1
}
