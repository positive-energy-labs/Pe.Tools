import { stripVTControlCharacters } from "node:util";
import { Effect } from "effect";

const redacted = "[redacted]";
const credentials = [
  /\bBearer[ \t]+[^\s,"'<>]+/gi,
  /\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA)[\w-]{8,}/g,
  /\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g,
  /\b(?:[\w-]*(?:key|token|secret|password)|credential)\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi,
  /\b(?:credential|api[ -]?key|access token)\s+[\w.+/=-]{8,}/gi,
];

export function makeEngineDiagnostics(secrets: () => Iterable<string> = () => []) {
  const redact = (text: string) => {
    text = stripVTControlCharacters(text);
    const values = [...secrets()].filter(Boolean).sort((a, b) => b.length - a.length);
    for (const value of values) {
      text = text.replaceAll(encodeURIComponent(Buffer.from(value).toString()), redacted);
      text = text.replaceAll(value, redacted);
      text = text.replaceAll(JSON.stringify(value).slice(1, -1), redacted);
    }
    for (const pattern of credentials) text = text.replace(pattern, redacted);
    return text;
  };
  return {
    redact,
    log: (text: string) => Effect.logDebug("Engine diagnostic", redact(text).slice(0, 300)),
  };
}

export const engineDiagnostics = makeEngineDiagnostics();
