export const redacted = "[redacted]";

// Mirrors the credential value matchers in tools/diagnostics/Export-Privacy.ps1.
const credentialName =
  /secret|token|key|passw(?:or)?d|credential|auth(?!or(?!iz))|cookie|passphrase|hostcontext|pecontext|pepageload|sharedaccesssignature/i;
export const isCredentialName = (name: string) => credentialName.test(name.replace(/[._-]/g, ""));

const tokens = [
  /(?:sk-(?:ant-|proj-|svcacct-)?|llx-|phc_|gh[pousr]_|github_pat_|xox[baprs]-|AIza|npm_|glpat-|pypi-)[a-z0-9_-]{4,}/gi,
  /(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/gi,
  /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gi,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gs,
  /(?<=\bBearer[ \t]+)[A-Za-z0-9._+/=-]+/gi,
  /(?<=\b(?:credential|api[ -]?key|access token)[ \t]+)[\w.+/=-]{8,}/gi,
  /(?<=https?:\/\/)[^/\s:@]+:[^/\s@]+(?=@)/gi,
  /(?<=\b(?:encodedcommand|encodedarguments|timinginput)[ \t]+["']?)[A-Za-z0-9+/=]+/gi,
];
const pair =
  /(?<![\w.-])(?:([\w.-]+)(["']?)[ \t]*[:=][ \t]*|--?([\w.-]+)[ \t]+)("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\[redacted\]|(?:(?:Basic|Bearer)[ \t]+)?[^\s"'<>,;}\]]+)/gi;
const entropyRun = /[A-Za-z0-9_+/-]{32,}={0,2}/g;
const hexOrGuid = /^(?:[0-9a-f]+|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;

function redactRun(run: string) {
  if (hexOrGuid.test(run)) return run;
  const counts = new Map<string, number>();
  for (const character of run) counts.set(character, (counts.get(character) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const fraction = count / run.length;
    entropy -= fraction * Math.log2(fraction);
  }
  return entropy >= 4.3 ? redacted : run;
}

function redactKnownValues(text: string, knownValues: readonly string[]) {
  for (const value of knownValues) {
    if (!value) continue;
    text = text
      .replaceAll(value, redacted)
      .replaceAll(JSON.stringify(value).slice(1, -1), redacted);
    try {
      text = text.replaceAll(encodeURIComponent(value), redacted);
    } catch {
      // An unpaired surrogate has no URI representation. The literal was already masked.
    }
  }
  return text;
}

function redactTokens(text: string) {
  for (const pattern of tokens) text = text.replace(pattern, redacted);
  return text;
}

/** Transcript text can contain JSON produced for the person. Keep its field names and hashes. */
export function redactTranscriptText(text: string, knownValues: readonly string[]): string {
  text = redactKnownValues(text, knownValues).replace(pair, (match, name, quote) =>
    !quote && name && /^(?:[\w-]*(?:key|token|secret|password)|credential)$/i.test(name)
      ? redacted
      : match,
  );
  return redactTokens(text);
}

function redactValues(text: string, knownValues: readonly string[]) {
  text = redactKnownValues(text, knownValues);
  text = text.replace(/(\b(?:Set-Cookie|Cookie)[ \t]*:[ \t]*).*$/gim, `$1${redacted}`);
  text = text.replace(pair, (match, name, _quote, flag, value: string) => {
    if (!isCredentialName(name ?? flag)) return match;
    const quote = /^["']/.test(value) ? value[0] : "";
    return `${match.slice(0, -value.length)}${quote}${redacted}${quote}`;
  });
  return redactTokens(text).replace(entropyRun, redactRun);
}

export function redactDiagnosticText(text: string, knownValues: readonly string[] = []): string {
  // Mask well-formed quoted pairs before decoding escaped text embedded in a provider message.
  const masked = redactValues(text, knownValues);
  const decoded = masked.replace(/\\u([0-9a-f]{4})|\\(["/])/gi, (_, code, character) =>
    code ? String.fromCharCode(Number.parseInt(code, 16)) : character,
  );
  if (decoded === masked) return masked;
  const result = redactValues(decoded, knownValues);
  return result === decoded ? masked : result;
}
