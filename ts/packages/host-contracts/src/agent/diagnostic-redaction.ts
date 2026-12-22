import { diagnosticSecrets, minimumKnownCredentialLength } from "../credential-read.ts";

export const redacted = "[redacted]";
const fieldLimit = 8 * 1024;
const cut = " [truncated]";

export function boundDiagnosticText(text: string, limit = fieldLimit): string {
  if (text.length <= limit) return text;
  if (limit <= cut.length) return cut.slice(0, limit);
  let end = limit - cut.length;
  while (end > 0 && !/\s/.test(text.charAt(end))) end--;
  return text.slice(0, end).trimEnd() + cut;
}

// Mirrors the credential value matchers in tools/diagnostics/Export-Privacy.ps1.
const credentialName =
  /secret|token|key|passw(?:or)?d|credential|auth(?!or(?!iz))|cookie|passphrase|hostcontext|pecontext|pepageload|sharedaccesssignature/i;
const isCredentialName = (name: string) => credentialName.test(name.replace(/[._-]/g, ""));

const tokens = [
  /(?:sk-(?:ant-|proj-|svcacct-)?|llx-|phc_|gh[pousr]_|github_pat_|xox[baprs]-|AIza|npm_|glpat-|pypi-)[a-z0-9_-]{4,}/gi,
  /(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/gi,
  /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gi,
];
const labeledTokens = [
  /(\bBearer[ \t]+)[A-Za-z0-9._+/=-]+/gi,
  /(\b(?:credential|api[ -]?key|access token)[ \t]+)[\w.+/=-]{8,}/gi,
  /(https?:\/\/)[^/\s:@]+:[^/\s@]+(?=@)/gi,
  /(\b(?:encodedcommand|encodedarguments|timinginput)[ \t]+["']?)[A-Za-z0-9+/=]+/gi,
];
export const pair =
  /(?<![\w.-])([\w.-]+)(["']?)[ \t]*[:=][ \t]*("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\[redacted\]|[^\s"'<>[{},;\]}]+)/gi;
const secretFlag = /(?<!\S)(--?([\w.-]+)[ \t]+)("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\S+)/g;
const percentRun = /%[\da-f]{2}(?:%[\da-f]{2}|[\w.~-])*/gi;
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

function redactKnownValues(text: string, known: readonly string[]) {
  for (const value of known) {
    text = text
      .replaceAll(value, redacted)
      .replaceAll(JSON.stringify(value).slice(1, -1), redacted);
    try {
      const uri = encodeURIComponent(value);
      text = text.replaceAll(encodeURIComponent(uri), redacted).replaceAll(uri, redacted);
    } catch {
      // An unpaired surrogate has no URI representation. The literal was already masked.
    }
    const bytes = new TextEncoder().encode(value);
    const binary = Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");
    const packed = btoa(binary);
    const forms = [packed, packed.replace(/=+$/, "")];
    for (const form of forms.flatMap((part) => [part, base64url(part)]))
      text = text.replaceAll(form, redacted);
    // An enclosing base64 value may start the secret after one or two bytes of a group.
    // Match the complete interior groups, then mask the adjacent characters sharing its bytes.
    for (const prefix of [0, 1, 2]) {
      const aligned = btoa("\0".repeat(prefix) + binary);
      const end = Math.floor((prefix + binary.length) / 3) * 4;
      const before = prefix ? 4 - prefix : 0;
      const after = Math.ceil((((prefix + binary.length) % 3) * 8) / 6);
      const interior = aligned.slice(prefix ? 4 : 0, end);
      for (const core of [interior, base64url(interior)]) {
        let index = text.indexOf(core);
        while (index !== -1) {
          let start = index;
          let finish = index + core.length;
          while (start > index - before && /[\w+/-]/.test(text[start - 1] ?? "")) start--;
          while (finish < index + core.length + after && /[\w+/-]/.test(text[finish] ?? ""))
            finish++;
          text = text.slice(0, start) + redacted + text.slice(finish);
          index = text.indexOf(core, start + redacted.length);
        }
      }
    }
  }
  return text;
}
const base64url = (value: string) => value.replaceAll("+", "-").replaceAll("/", "_");

export function redactTokens(text: string) {
  for (const pattern of tokens) text = text.replace(pattern, redacted);
  for (const pattern of labeledTokens) text = text.replace(pattern, `$1${redacted}`);
  return text.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gs,
    redacted,
  );
}

export const orderedSecrets = (values: Iterable<string>) =>
  [...values]
    .filter((value) => value.length >= minimumKnownCredentialLength)
    .sort((left, right) => right.length - left.length);

// Both sinks treat JSON numbers as indivisible and skip numeric text inside quoted strings.
export const jsonAtom =
  /"(?:\\.|[^"\\])*"|([[,:]\s*)(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?=\s*[,}\]])/g;

function maskLogRecord(text: string, known: readonly string[]) {
  let result = "";
  let offset = 0;
  let quoted: RegExpMatchArray | undefined;
  for (const match of text.matchAll(jsonAtom)) {
    const [, prefix, number] = match;
    if (prefix === undefined || number === undefined) {
      quoted = match;
      continue;
    }
    const start = match.index + prefix.length;
    const credentialField =
      prefix.startsWith(":") &&
      quoted?.index !== undefined &&
      quoted.index >= offset &&
      !text.slice(quoted.index + quoted[0].length, match.index).trim() &&
      isCredentialName(quoted[0].slice(1, -1));
    result += redactDiagnosticText(text.slice(offset, start), known);
    // A bare JSON number is indivisible, even when it contains a registered value.
    result += credentialField || known.includes(number) ? JSON.stringify(redacted) : number;
    offset = start + number.length;
  }
  return boundDiagnosticText(result + redactDiagnosticText(text.slice(offset), known));
}

export function maskLiterals(text: string, known: readonly string[]) {
  for (const value of known) text = text.replaceAll(value, redacted);
  return text;
}

function redactValues(text: string, known: readonly string[]) {
  text = redactTokens(redactKnownValues(text, known));
  text = text.replace(/(\b(?:Set-Cookie|Cookie)[ \t]*:[ \t]*).*$/gim, `$1${redacted}`);
  text = text.replace(pair, (match, name, _quote, value: string) => {
    if (!isCredentialName(name)) return match;
    const quote = /^["']/.test(value) ? value[0] : "";
    return `${match.slice(0, -value.length)}${quote}${redacted}${quote}`;
  });
  return text
    .replace(secretFlag, (match, prefix, name) =>
      isCredentialName(name) ? prefix + redacted : match,
    )
    .replace(entropyRun, redactRun);
}

export function redactDiagnosticText(
  text: string,
  knownValues: Iterable<string> = diagnosticSecrets.current(),
): string {
  const known = orderedSecrets(knownValues);
  text = boundDiagnosticText(text).replace(percentRun, (encoded) => {
    let decoded = encoded;
    for (let pass = 0; pass < 2; pass++) {
      try {
        decoded = decodeURIComponent(decoded);
      } catch {
        break;
      }
      if (redactValues(decoded, known) !== decoded) return redacted;
    }
    return encoded;
  });
  // Mask well-formed quoted pairs before decoding escaped text embedded in a provider message.
  const masked = redactValues(text, known);
  const decoded = masked.replace(/\\u([0-9a-f]{4})|\\(["/])/gi, (_, code, character) =>
    code ? String.fromCharCode(Number.parseInt(code, 16)) : character,
  );
  if (decoded === masked) return boundDiagnosticText(masked);
  const result = redactValues(decoded, known);
  return boundDiagnosticText(result === decoded ? masked : result);
}

export function redactDiagnosticLines(text: string) {
  const writer = diagnosticLineWriter();
  return writer.push(text) + writer.flush("");
}

/** Project complete records once for both the terminal and its optional file mirror. */
export function diagnosticLineWriter(append?: (line: string) => void) {
  let output = "";
  function write(line: string) {
    output += line;
    append?.(line);
  }
  function take() {
    const text = output;
    output = "";
    return text;
  }
  let pending = "";
  let pendingSecrets = new Set<string>();
  let held = "";
  let heldSecrets = new Set<string>();
  let tail = "";
  let scanned = 0;
  let opening: { index: number; end: string } | undefined;
  let closed = false;
  let privateKey: { end: string; masked: string; lines: number } | undefined;
  const scanMarkers = (part: string) => {
    const data = tail + part;
    const start = scanned - tail.length;
    scanned += part.length;
    tail = data.slice(-128);
    let cursor = 0;
    if (!privateKey && !opening) {
      // A complete marker fits in the 128-character tail (27 fixed characters).
      const begin = /-----BEGIN ([A-Z0-9 ]{0,101}PRIVATE KEY-----)/.exec(data);
      if (begin) {
        opening = { index: start + begin.index, end: "-----END " + begin[1] };
        cursor = begin.index + begin[0].length;
      }
    }
    const end = privateKey?.end ?? opening?.end;
    if (end && data.indexOf(end, cursor) !== -1) closed = true;
  };
  const finish = (ending: string) => {
    const line = pending;
    const known = pendingSecrets;
    pendingSecrets = new Set();
    const open = opening;
    const hasEnd = closed;
    pending = "";
    tail = "";
    scanned = 0;
    opening = undefined;
    closed = false;
    if (privateKey) {
      if (hasEnd) {
        if (privateKey.masked) write(privateKey.masked + ending);
        privateKey = undefined;
      } else if (++privateKey.lines === 64) {
        write(privateKey.masked + ending);
        // Keep dropping the body after the bound until the matching END arrives.
        privateKey.masked = "";
      }
      return;
    }
    if (open && !hasEnd) {
      privateKey = {
        end: open.end,
        masked:
          boundDiagnosticText(
            redactDiagnosticText(line.slice(0, open.index), known),
            fieldLimit - redacted.length,
          ) + redacted,
        lines: 1,
      };
      return;
    }
    write(maskLogRecord(line, orderedSecrets(known)) + ending);
  };
  const enqueue = (text: string, known: Iterable<string>) => {
    text = maskLiterals(text, orderedSecrets([...known].filter((value) => value.includes("\n"))));
    let offset = 0;
    while (offset < text.length) {
      for (const value of known) pendingSecrets.add(value);
      const newline = text.indexOf("\n", offset);
      const end = newline === -1 ? text.length : newline;
      // Marker scanning keeps its own small tail and sees bytes beyond the text cap.
      scanMarkers(text.slice(offset, end));
      // Retain one character beyond the limit so the redactor can identify a cut token.
      pending += text.slice(offset, Math.min(end, offset + fieldLimit + 1 - pending.length));
      if (newline === -1) break;
      finish("\n");
      offset = newline + 1;
    }
  };
  return {
    push(chunk: string) {
      const known = diagnosticSecrets.current();
      for (const value of heldSecrets) known.add(value);
      // Find incomplete matches in the raw text before replacing any overlapping shorter value.
      const text = held + chunk;
      let end = text.length;
      for (const value of known) {
        if (!value.includes("\n")) continue;
        let start = text.indexOf(value[0], Math.max(0, text.length - value.length + 1));
        while (start !== -1 && !value.startsWith(text.slice(start)))
          start = text.indexOf(value[0], start + 1);
        if (start !== -1) end = Math.min(end, start);
      }
      held = text.slice(end);
      heldSecrets = held ? known : new Set();
      enqueue(text.slice(0, end), known);
      return take();
    },
    flush(ending = "\n") {
      enqueue(held, heldSecrets);
      held = "";
      heldSecrets.clear();
      if (pending) finish(ending);
      if (privateKey?.masked) write(privateKey.masked + ending);
      privateKey = undefined;
      return take();
    },
  };
}
