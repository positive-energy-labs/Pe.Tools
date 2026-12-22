import { diagnosticSecrets } from "../credential-read.ts";

export function redactDiagnosticText(text: string) {
  for (const secret of diagnosticSecrets.current()) text = text.replaceAll(secret, "[redacted]");
  return text.replace(/\b(?:Bearer[ \t]+|sk-|ghp_)[\w.~+/=-]+/gi, "[redacted]");
}
