param([Microsoft.Win32.RegistryKey]$software = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software', $true))
$ErrorActionPreference = 'Stop'
try {
    foreach ($name in $software.GetSubKeyNames()) {
        if ($name -cnotmatch '^AI Taskboard Update QA ([1-9][0-9]{0,9})-([0-9a-f]{8})$') { continue }
        $workerId = [long]$Matches[1]
        $suffix = $Matches[2]
        if ($workerId -gt [int]::MaxValue) { continue }
        try {
            $worker = [Diagnostics.Process]::GetProcessById([int]$workerId)
            try {
                if (!$worker.HasExited) { continue }
            } finally { $worker.Dispose() }
        } catch [ArgumentException] {
            # This worker has exited. Its private NSIS keys belong to one run.
        }
        $run = $software.OpenSubKey($name)
        if (!$run) { continue }
        try {
            $install = $run.GetValue('InstallLocation')
            if ($install -isnot [string] -or $install -notmatch '\\taskboard-update-install-[a-z0-9]{6}\\Installed client with spaces$') { continue }
            if (@($run.GetSubKeyNames() | Where-Object { $_ -ne 'Uninstall' }).Count) { continue }
            $uninstall = $run.OpenSubKey('Uninstall')
            if ($uninstall) {
                try {
                    $command = $uninstall.GetValue('UninstallString')
                    if ($command -and $command -ne ('"{0}\Uninstall AI Taskboard QA {1}.exe" /currentuser' -f $install, $suffix)) { continue }
                } finally { $uninstall.Dispose() }
            }
        } finally { $run.Dispose() }
        $software.DeleteSubKeyTree($name, $false)
        Write-Output "Cleaned HKCU\Software\$name"
    }
} finally {
    $software.Dispose()
}
