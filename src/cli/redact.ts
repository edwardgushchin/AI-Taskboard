const secretName = /\b(?:api[_ -]?key|(?:access[_ -]?|refresh[_ -]?)?token|password|passwd|(?:client[_ -]?)?secret)|пароль|токен/;
// Logs may contain JSON inside a line or end partway through a quoted value.
const jsonSecret = new RegExp(
  String.raw`("(?:${secretName.source})"\s*:\s*)(?:"(?:\\.|[^"\\\r\n])*(?:"|\\?(?=\r?\n|$))|[^"\s,;{}\[\]]+)`, "gi");
const textSecret = new RegExp(
  String.raw`(${secretName.source})\s*[:=]\s*(?:"[^"]*"|'[^']*'|\x60[^\x60]*\x60|[^\s,;]+)`, "gi");

export function redactSecrets(text: string): string {
  return text
    .replace(jsonSecret, '$1"[redacted]"')
    .replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/g, "[private key redacted]")
    .replace(textSecret, "$1=[redacted]")
    .replace(/\b(Bearer|Basic)\s+[a-z0-9._~+/=-]+/gi, "$1 [redacted]")
    .replace(/\b(?:sk-(?:proj-)?[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9]{16,}|github_pat_[a-z0-9_]{16,}|AKIA[A-Z0-9]{16}|eyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+)\b/gi, "[redacted]");
}
