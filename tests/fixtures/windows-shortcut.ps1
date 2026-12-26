param($Root, $Templates, $Compiler, $Plugins)
$ErrorActionPreference = 'Stop'
if (!$Root -or (Get-ChildItem -LiteralPath $Root -Force)) {
    throw 'Expected an empty temporary profile'
}
$appId = (Get-Content electron-builder.json -Raw | ConvertFrom-Json).appId
$build = (Resolve-Path build).Path
Copy-Item "$PSScriptRoot\windows-shortcut.nsi" $Root
& $Compiler /V1 "/DPLUGINS=$Plugins" "/DTEMPLATES=$Templates" "/DBUILD_RESOURCES_DIR=$build" "/DAPP_ID=$appId" "$Root\windows-shortcut.nsi"
if ($LASTEXITCODE) {
    throw "makensis failed: $LASTEXITCODE"
}

function Get-UserLinks {
    foreach ($folder in 'DesktopDirectory', 'Programs') {
        $base = [Environment]::GetFolderPath($folder)
        if ($base) {
            $path = Join-Path $base 'AI Taskboard.lnk'
            if (Test-Path -LiteralPath $path) {
                $folder + ':' + [Convert]::ToBase64String([IO.File]::ReadAllBytes($path))
            }
        }
    }
}
function Install([string] $flags) {
    $process = Start-Process "$Root\shortcut-test.exe" -ArgumentList $flags -WindowStyle Hidden -Wait -PassThru
    if ($process.ExitCode) {
        throw "NSIS failed: $($process.ExitCode)"
    }
}
$wsh = New-Object -ComObject WScript.Shell
$shell = New-Object -ComObject Shell.Application
$installed = "$Root\Installed client"
$app = "$installed\AI Taskboard.exe"
$old = "$Root\.worktrees\T-0395\release\win-unpacked"
$menu = "$Root\Programs\AI Taskboard.lnk"
$desktop = "$Root\Desktop\AI Taskboard.lnk"
New-Item -ItemType Directory -Path "$Root\Programs", "$Root\Desktop", $installed, $old | Out-Null
New-Item -ItemType File -Path $app, "$old\AI Taskboard.exe" | Out-Null
$before = (Get-UserLinks) -join ','
$update = '/S --updated /currentuser'
try {
    Install '/S /currentuser'
    foreach ($stale in $menu, $desktop) {
        $link = $wsh.CreateShortcut($stale)
        $link.TargetPath = "$old\AI Taskboard.exe"
        $link.WorkingDirectory = $old
        $link.IconLocation = "$old\AI Taskboard.exe,0"
        $link.Save()
        Install "$update --baseline"
        if ($wsh.CreateShortcut($stale).TargetPath -ne "$old\AI Taskboard.exe") {
            throw 'The unmodified template did not reproduce the stale target'
        }
        if ($stale -eq $desktop) {
            Remove-Item -LiteralPath "$old\AI Taskboard.exe"
        }
        Install $update
        foreach ($path in $menu, $desktop) {
            $link = $wsh.CreateShortcut($path)
            $item = $shell.NameSpace((Split-Path $path)).ParseName('AI Taskboard.lnk')
            if ($item.ExtendedProperty('System.AppUserModel.ID') -ne $appId -or
                $link.TargetPath -ne $app -or $link.WorkingDirectory -ne $installed -or
                ($link.IconLocation -replace ',\s*0$', '') -ne $app) {
                throw "Invalid $path -> $($link.TargetPath), $($link.WorkingDirectory), $($link.IconLocation)"
            }
        }
    }
    $custom = $wsh.CreateShortcut($menu)
    $custom.WorkingDirectory = $Root
    $custom.IconLocation = "$Root\custom.ico,0"
    $custom.Save()
    $menuBytes = [Convert]::ToBase64String([IO.File]::ReadAllBytes($menu))
    $custom = $wsh.CreateShortcut($desktop)
    $custom.Arguments = '--custom'
    $custom.TargetPath = "$old\AI Taskboard.exe"
    $custom.Save()
    $original = [Convert]::ToBase64String([IO.File]::ReadAllBytes($desktop))
    Install $update
    if ([Convert]::ToBase64String([IO.File]::ReadAllBytes($menu)) -cne $menuBytes) {
        throw 'Modified custom icon or working directory'
    }
    Remove-Item -LiteralPath $menu
    Install $update
    if ((Test-Path $menu) -or [Convert]::ToBase64String([IO.File]::ReadAllBytes($desktop)) -cne $original) {
        throw 'Recreated menu link or modified customized desktop link'
    }
    Remove-Item -LiteralPath $desktop
    $other = $wsh.CreateShortcut($menu)
    $other.TargetPath = "$old\AI Taskboard.exe"
    $other.Save()
    $original = [Convert]::ToBase64String([IO.File]::ReadAllBytes($menu))
    Install $update
    if ((Test-Path $desktop) -or [Convert]::ToBase64String([IO.File]::ReadAllBytes($menu)) -cne $original) {
        throw 'Recreated desktop link or modified unrelated menu link'
    }
    Remove-Item -LiteralPath $menu
    Install $update
    if ((Test-Path $desktop) -or (Test-Path $menu)) {
        throw 'Recreated deleted shortcuts'
    }
} finally {
    if (((Get-UserLinks) -join ',') -cne $before) {
        throw 'User shortcuts changed'
    }
}
