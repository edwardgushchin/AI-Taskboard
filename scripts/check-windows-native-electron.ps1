param([Parameter(Mandatory)][string] $Report)

$ErrorActionPreference = 'Stop'
if (-not $IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:GITHUB_JOB -ne 'windows-native-electron') {
    throw 'Run this check on the GitHub-hosted Windows job windows-native-electron.'
}

Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class NativeElectronDesktop {
    [DllImport("kernel32.dll")]
    public static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")]
    public static extern IntPtr GetThreadDesktop(uint thread);
    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")]
    public static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder value,
        int bytes, out uint required);
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr window);
}
'@

function Get-DesktopName([IntPtr] $Handle) {
    $name = [Text.StringBuilder]::new(256)
    $required = [uint32] 0
    if (-not [NativeElectronDesktop]::GetUserObjectInformation($Handle, 2, $name, 512, [ref] $required)) {
        throw [ComponentModel.Win32Exception]::new()
    }
    $name.ToString()
}

function Test-Foreground([string] $Name, [string] $Entry) {
    $profile = Join-Path $scratch $Name
    [void] [IO.Directory]::CreateDirectory($profile)
    $before = [NativeElectronDesktop]::GetForegroundWindow()
    $check = [ordered] @{ name = $Name; foregroundBefore = $before.ToInt64(); status = 'started' }
    $evidence.scenarios += $check
    $environment = @{
        TASKBOARD_CHECK_WINDOW_MODE = $null
        ELECTRON_RUN_AS_NODE = $null
        APPDATA = $profile
        LOCALAPPDATA = $profile
    }
    $process = Start-Process -FilePath $electron -ArgumentList @("`"$Entry`"", "--user-data-dir=`"$profile`"") `
        -Environment $environment -PassThru
    try {
        $check.pid = $process.Id
        $check.session = $process.SessionId
        if ($check.session -ne $evidence.session) {
            throw "$Name launched outside the runner session."
        }
        $deadline = [DateTime]::UtcNow.AddSeconds(25)
        do {
            $process.Refresh()
            $window = $process.MainWindowHandle
            $foreground = [NativeElectronDesktop]::GetForegroundWindow()
            $visible = $window -ne [IntPtr]::Zero -and [NativeElectronDesktop]::IsWindowVisible($window)
            if ($visible -and $foreground -eq $window -and $foreground -ne $before) {
                break
            }
            Start-Sleep -Milliseconds 100
        } until ($process.HasExited -or [DateTime]::UtcNow -ge $deadline)
        $check.window = $window.ToInt64()
        $check.visible = $visible
        $check.foregroundAfter = $foreground.ToInt64()
        if (-not $visible -or $foreground -ne $window -or $foreground -eq $before) {
            throw "$Name did not become visible and take foreground focus."
        }
        if (-not $process.CloseMainWindow() -or -not $process.WaitForExit(15000) -or $process.ExitCode -ne 0) {
            throw "$Name did not close cleanly."
        }
        $check.status = 'passed'
    } finally {
        if (-not $process.HasExited) {
            $process.Kill($true)
            $process.WaitForExit()
        }
        $check.exitCode = $process.ExitCode
        $process.Dispose()
    }
}

$electronPackage = Join-Path (Get-Location).Path 'node_modules/electron'
$evidence = [ordered] @{
    date = [DateTime]::UtcNow.ToString('o')
    sha = (git rev-parse HEAD)
    node = (node --version)
    electron = (Get-Content -LiteralPath (Join-Path $electronPackage 'package.json') -Raw | ConvertFrom-Json).version
    image = $env:ImageOS
    imageVersion = $env:ImageVersion
    run = "$env:GITHUB_SERVER_URL/$env:GITHUB_REPOSITORY/actions/runs/$env:GITHUB_RUN_ID/attempts/$env:GITHUB_RUN_ATTEMPT"
    session = (Get-Process -Id $PID).SessionId
    scenarios = @()
}
$scratch = [IO.Directory]::CreateTempSubdirectory('ai-taskboard-native-').FullName
try {
    # The first import can download Electron and write progress to stdout.
    $pathFile = Join-Path $scratch 'electron-executable.txt'
    node -e "require('node:fs').writeFileSync(process.argv[1], require('electron'))" $pathFile
    if ($LASTEXITCODE -ne 0) {
        throw "Electron initialization exited with code $LASTEXITCODE."
    }
    $electron = (Get-Item -LiteralPath (Get-Content -LiteralPath $pathFile -Raw)).FullName
    $inputDesktop = [NativeElectronDesktop]::OpenInputDesktop(0, $false, 1)
    if ($inputDesktop -eq [IntPtr]::Zero) {
        throw [ComponentModel.Win32Exception]::new()
    }
    try {
        $evidence.inputDesktop = Get-DesktopName $inputDesktop
        $evidence.threadDesktop = Get-DesktopName ([NativeElectronDesktop]::GetThreadDesktop(
            [NativeElectronDesktop]::GetCurrentThreadId()))
        if ($evidence.session -eq 0 -or $evidence.inputDesktop -ne $evidence.threadDesktop) {
            throw 'The runner thread is outside the active input desktop.'
        }
    } finally {
        [void] [NativeElectronDesktop]::CloseDesktop($inputDesktop)
    }
    $probe = Join-Path $scratch 'probe.cjs'
@'
const { app, BrowserWindow } = require("electron");
app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
  await window.loadURL("data:text/html,<title>Electron foreground probe</title>");
  window.show();
  window.focus();
}).catch(error => {
  console.error(error);
  app.exit(1);
});
'@ | Set-Content -LiteralPath $probe -Encoding utf8
    Test-Foreground 'readiness' $probe
    $evidence.ready = $true
    Test-Foreground 'normal-launch' (Get-Location).Path
    Test-Foreground 'normal-relaunch' (Get-Location).Path
    Add-Content -LiteralPath $env:GITHUB_OUTPUT -Value 'desktop-ready=true'
    $env:TASKBOARD_NATIVE_DESKTOP_READY = '1'
    $clipboardArtifacts = Join-Path ([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($Report))) 'clipboard'
    $clipboardChecks = @(
        @{ name = 't0474'; script = 'scripts/check-manager-dialogue-queue.mjs'; arguments = @('--require-matching-native'); evidence = 'queued-image-native-trace.json' }
    )
    $evidence.clipboard = @()
    $node = (Get-Command node -CommandType Application | Select-Object -First 1).Source
    foreach ($check in $clipboardChecks) {
        $checkDir = Join-Path $scratch $check.name
        [void] [IO.Directory]::CreateDirectory($checkDir)
        $entry = (Get-Item -LiteralPath $check.script).FullName
        $log = Join-Path $checkDir 'stderr.txt'
        $arguments = @("`"$entry`"", '--native-clipboard', '--artifacts', "`"$clipboardArtifacts`"") + $check.arguments
        $environment = @{
            TASKBOARD_CHECK_DIR = $checkDir
            TASKBOARD_CHECK_NODE = $node
            TASKBOARD_CHECK_WINDOW_MODE = $null
            ELECTRON_RUN_AS_NODE = $null
            APPDATA = $checkDir
            LOCALAPPDATA = $checkDir
        }
        $process = Start-Process -FilePath $electron -ArgumentList $arguments -Environment $environment `
            -RedirectStandardError $log -PassThru
        try {
            if (-not $process.WaitForExit(180000)) {
                throw "$($check.script) timed out."
            }
            $evidence.clipboard += @{ script = $check.script; exitCode = $process.ExitCode; evidence = $check.evidence }
            if ($process.ExitCode -ne 0) {
                Get-Content -LiteralPath $log
            }
        } finally {
            if (-not $process.HasExited) {
                $process.Kill($true)
                $process.WaitForExit()
            }
            $process.Dispose()
        }
    }
    $failedChecks = @($evidence.clipboard | Where-Object { $_.exitCode -ne 0 })
    if ($failedChecks.Count -gt 0) {
        throw ('System clipboard check failed: ' + ($failedChecks.script -join ', '))
    }
} catch {
    $evidence.error = $_.Exception.Message
    throw
} finally {
    try {
        foreach ($file in [IO.Directory]::EnumerateFiles($scratch, '*', [IO.SearchOption]::AllDirectories)) {
            $info = [IO.FileInfo]::new($file)
            if ($info.IsReadOnly) { $info.IsReadOnly = $false }
        }
        [IO.Directory]::Delete($scratch, $true)
        $evidence.profileRemoved = -not (Test-Path -LiteralPath $scratch)
    } finally {
        $reportPath = [IO.Path]::GetFullPath($Report)
        [void] [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($reportPath))
        $evidence | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $reportPath -Encoding utf8
    }
}
