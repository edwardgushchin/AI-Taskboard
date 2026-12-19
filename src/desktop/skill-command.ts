import { join } from "node:path";
import { TaskboardError, type ExpertPhase } from "../cli/model.ts";

export function skillCommands(plan?: ExpertPhase) {
  return plan ? [plan, ...plan.stages].flatMap(scope =>
    Object.values(scope.skillChecks ?? {}).flatMap(check => "command" in check ? [check.command] : [])) : [];
}

export function scansStdin(command: string) {
  return /(?:^|[\\/\s'"])scan\.py['"]?\s+(?:\S+\s+)*?['"]?-['"]?(?=\s|$)/i.test(command);
}

export function skillShell(command: string, stdin?: string) {
  const env: Record<string, string> = {};
  if (stdin !== undefined) {
    env.AI_TASKBOARD_SUMMARY = stdin;
    env.PYTHONIOENCODING = "utf-8";
    command = process.platform === "win32"
      ? "$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n$env:AI_TASKBOARD_SUMMARY | " + command
      : 'printf "%s" "$AI_TASKBOARD_SUMMARY" | ' + command;
  }
  const argv = process.platform === "win32"
    ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command]
    : ["/bin/bash", "-c", command];
  return { argv, env };
}

// Parse assignments as data. Never evaluate a plan or its arguments during discovery.
const probe = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
foreach ($line in (ConvertFrom-Json $env:AI_TASKBOARD_CHECKS)) {
  $ast = [Management.Automation.Language.Parser]::ParseInput($line, [ref]$null, [ref]$null)
  $calls = $ast.FindAll({
    param($node)
    $node -is [Management.Automation.Language.CommandAst] -and
      $node.Parent.Parent -eq $ast.EndBlock
  }, $false)
  foreach ($call in $calls) {
    $name = $call.GetCommandName()
    if (!$name) {
      continue
    }
    $tool = Get-Command -Name ([WildcardPattern]::Escape($name)) -ErrorAction SilentlyContinue | Select-Object -First 1
    if (!$tool) {
      throw "Cannot find $name. Install it or correct PATH in the executor profile."
    }
    if ($call.Extent.Text -notmatch '(?:^|[\\/\s''"])scan\.py[''"]?(?:\s|$)') {
      continue
    }
    if ($tool.Name -notmatch '^(python[0-9.]*|py)(\.exe)?$' -or $tool.CommandType -ne 'Application') {
      continue
    }
    $python = $tool.Source
    $options = @()
    foreach ($arg in ($call.CommandElements | Select-Object -Skip 1)) {
      if ($arg.Extent.Text -cnotmatch '^-(?:[23](?:\.\d+)?|[IsSEBu])$') {
        break
      }
      $options += $arg.Extent.Text
    }
    $env:PYTHONDONTWRITEBYTECODE = '1'
    $ErrorActionPreference = 'Continue'
    try {
      $result = & $python @options -c 'import sys; sys.path[:] = [p for p in sys.path if p]; import razdel, pymorphy3; print(731091)' 2>&1
      $ok = $?
    } catch {
      $ok = $false
      $result = $_.Exception.Message
    }
    $ErrorActionPreference = 'Stop'
    if (!$ok -or $result -notcontains '731091') {
      throw "Cannot run $python with razdel and pymorphy3. Check the Python alias and install both packages for this interpreter in the executor profile. $result"
    }
    # Only inspect literal paths. Never evaluate expressions from the assignment.
    foreach ($arg in ($call.CommandElements | Select-Object -Skip 1)) {
      if ($arg -isnot [Management.Automation.Language.StringConstantExpressionAst] -or
          $arg.Value -notmatch '(?:^|[\\/])scan\.py$') {
        continue
      }
      try {
        [IO.File]::OpenRead($arg.Value).Dispose()
      } catch {
        throw "Cannot read $($arg.Value). Restore scan.py or correct the assigned path and check read access. $($_.Exception.Message)"
      }
      break
    }
  }
}
`;

export async function checkSkillEnvironment(commands: string[], execute: (argv: string[], env: Record<string, string>) =>
  Promise<{ exitCode: number; stderr: string; stdout: string }>) {
  if (process.platform !== "win32" || !commands.length) {
    return;
  }
  const result = await execute(skillShell(probe).argv, { AI_TASKBOARD_CHECKS: JSON.stringify(commands) });
  if (result.exitCode !== 0) {
    throw new TaskboardError("SKILL_COMMAND_UNAVAILABLE",
      "Check the assigned skill environment and retry without changing permissions. " +
      (result.stderr || result.stdout || "Probe exited with code " + result.exitCode).slice(0, 2000));
  }
}
