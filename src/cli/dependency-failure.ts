export function dependencyFailure(diagnostic: string): string | undefined {
  const code = diagnostic.match(/\b(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND)\b/)?.[0];
  if (!code) return;
  const name = diagnostic.match(/Cannot find (?:package|module) ['"]((?:@[\w-][\w.-]*\/)?[\w-][\w.-]*)['"]/)?.[1];
  const file = diagnostic.match(/Cannot find module ['"][^'"\r\n]*[\\/]([\w-][\w.-]*\.(?:[cm]?[jt]s|json|node))['"]/)?.[1];
  return "CLI dependency unavailable (" + code + "): " + (name ?? file ?? "unknown module")
    + ". Restore project dependencies, restart AI Taskboard and check the task revision before retrying.";
}
