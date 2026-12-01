import { stripVTControlCharacters } from "node:util";
import { EngineSentence } from "@pe/agent-contracts/pea-session";

const redacted = "[redacted]";
const credentials = [
  /\bBearer[ \t]+[^\s,"'<>]+/gi,
  /\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA)[\w-]{8,}/g,
  /\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g,
  /\b(?:[\w-]*(?:key|token|secret|password)|credential)\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi,
  /\b(?:credential|api[ -]?key|access token)\s+[\w.+/=-]{8,}/gi,
];

export function makeEngineDiagnostics(
  secrets: () => Iterable<string> = () => [],
  includeEngineText: () => boolean = () => true,
) {
  const redact = (text: string) => {
    text = stripVTControlCharacters(text);
    const values = [...secrets()].filter(Boolean).sort((a, b) => b.length - a.length);
    for (const value of values) {
      text = text.replaceAll(value, redacted);
      text = text.replaceAll(JSON.stringify(value).slice(1, -1), redacted);
    }
    for (const pattern of credentials) text = text.replace(pattern, redacted);
    return text;
  };
  return {
    redact,
    sentence: (authored: string, diagnostic?: string | null) => {
      const clean = redact(includeEngineText() ? (diagnostic ?? "") : "")
        .replace(
          /\b(?=[A-Za-z0-9+/_-]{28,}\b)(?=[A-Za-z0-9+/_-]*\d)[A-Za-z0-9+/_-]+={0,2}/g,
          redacted,
        )
        .replace(/\s+/g, " ")
        .trim();
      const message = clean || redact(authored);
      return EngineSentence.make(message.length <= 300 ? message : `${message.slice(0, 299)}…`);
    },
  };
}

export const engineDiagnostics = makeEngineDiagnostics();
