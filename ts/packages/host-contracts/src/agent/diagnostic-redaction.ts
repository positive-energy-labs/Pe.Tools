import {
  currentDiagnosticSecrets,
  minimumKnownCredentialLength,
} from "@pe/host-contracts/credential-read";
export {
  currentDiagnosticSecrets,
  registerDiagnosticSecrets,
} from "@pe/host-contracts/credential-read";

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
export const isCredentialName = (name: string) => credentialName.test(name.replace(/[._-]/g, ""));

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
const pair =
  /(?<![\w.-])([\w.-]+)(["']?)[ \t]*[:=][ \t]*("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\[redacted\]|[^\s"'<>\[{},;\]}]+)/gi;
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

function redactKnownValues(text: string, knownValues: Iterable<string>, encoded = false) {
  for (const value of orderedSecrets(knownValues)) {
    text = text
      .replaceAll(value, redacted)
      .replaceAll(JSON.stringify(value).slice(1, -1), redacted);
    try {
      const uri = encodeURIComponent(value);
      text = text.replaceAll(encodeURIComponent(uri), redacted).replaceAll(uri, redacted);
    } catch {
      // An unpaired surrogate has no URI representation. The literal was already masked.
    }
    if (encoded) {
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
  }
  return text;
}
const base64url = (value: string) => value.replaceAll("+", "-").replaceAll("/", "_");

function redactTokens(text: string) {
  for (const pattern of tokens) text = text.replace(pattern, redacted);
  for (const pattern of labeledTokens) text = text.replace(pattern, `$1${redacted}`);
  const privateKeyStart = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;
  const privateKeyEnd = /-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
  let start: RegExpExecArray | null;
  let offset = 0;
  let projected = "";
  while ((start = privateKeyStart.exec(text))) {
    privateKeyEnd.lastIndex = privateKeyStart.lastIndex;
    const end = privateKeyEnd.exec(text);
    projected += text.slice(offset, start.index) + redacted;
    if (!end) return projected;
    offset = privateKeyStart.lastIndex = privateKeyEnd.lastIndex;
  }
  if (offset) return projected + text.slice(offset);
  return text;
}

/** Mask a serialized outbound JSON payload without cutting escapes or producing invalid JSON. */
export function maskSerializedSecrets(json: string): string {
  const known = orderedSecrets(currentDiagnosticSecrets());
  const exact = new Set(known);
  return json.replace(
    /"(?:\\.|[^"\\])*"|[\[,:]\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?=\s*[,}\]])/g,
    (literal, number?: string) => {
      if (number !== undefined)
        return exact.has(number)
          ? literal.slice(0, -number.length) + JSON.stringify(redacted)
          : literal;
      const decoded: unknown = literal.includes("\\") ? JSON.parse(literal) : literal.slice(1, -1);
      if (typeof decoded !== "string") return literal;
      const masked = redactOutputPatterns(maskLiterals(decoded, known));
      return masked === decoded ? literal : JSON.stringify(masked);
    },
  );
}

const orderedSecrets = (values: Iterable<string>) =>
  [...values]
    .filter((value) => value.length >= minimumKnownCredentialLength)
    .sort((left, right) => right.length - left.length);

export const maskKnownSecretsInText = (text: string) =>
  maskLiterals(text, orderedSecrets(currentDiagnosticSecrets()));

function maskLogRecord(text: string, known: readonly string[]) {
  const numbers = /"(?:\\.|[^"\\])*"|([\[,:]\s*)(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?=\s*[,}\]])/g;
  let result = "";
  let offset = 0;
  let quoted: RegExpMatchArray | undefined;
  for (const match of text.matchAll(numbers)) {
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

function maskLiterals(text: string, known: readonly string[]) {
  for (const value of known) text = text.replaceAll(value, redacted);
  return text;
}

const redactOutputPatterns = (text: string) =>
  redactTokens(
    text.replace(pair, (match, name, quote) =>
      !quote && name && /^(?:[\w-]*(?:key|token|secret|password)|credential)$/i.test(name)
        ? redacted
        : match,
    ),
  );

/** Terminal sign-in output crosses a separate HTTP response and can contain a sign-in URL. */
export const redactSignInOutput = (text: string, knownValues: readonly string[]) =>
  redactOutputPatterns(redactKnownValues(text, knownValues));

function redactValues(text: string, knownValues: Iterable<string>) {
  text = redactTokens(redactKnownValues(text, knownValues, true));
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
  knownValues: Iterable<string> = currentDiagnosticSecrets(),
): string {
  text = boundDiagnosticText(text).replace(percentRun, (encoded) => {
    let decoded = encoded;
    for (let pass = 0; pass < 2; pass++) {
      try {
        decoded = decodeURIComponent(decoded);
      } catch {
        break;
      }
      if (redactValues(decoded, knownValues) !== decoded) return redacted;
    }
    return encoded;
  });
  // Mask well-formed quoted pairs before decoding escaped text embedded in a provider message.
  const masked = redactValues(text, knownValues);
  const decoded = masked.replace(/\\u([0-9a-f]{4})|\\(["/])/gi, (_, code, character) =>
    code ? String.fromCharCode(Number.parseInt(code, 16)) : character,
  );
  if (decoded === masked) return boundDiagnosticText(masked);
  const result = redactValues(decoded, knownValues);
  return boundDiagnosticText(result === decoded ? masked : result);
}

export const redactDiagnosticLines = (text: string) => {
  let redacted = "";
  const writer = diagnosticLineWriter((line) => {
    redacted += line;
  });
  writer.push(text);
  writer.flush("");
  return redacted;
};

/** A stdio write can end in the middle of a credential. Commit only complete, bounded lines. */
export function diagnosticLineWriter(write: (line: string) => void) {
  let pending = "";
  let pendingSecrets = new Set<string>();
  let held = "";
  let heldSecrets: readonly string[] = [];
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
      const begin = "-----BEGIN ";
      for (let i = data.indexOf(begin); i !== -1; i = data.indexOf(begin, i + begin.length)) {
        const label = /^[A-Z0-9 ]*PRIVATE KEY-----/.exec(data.slice(i + begin.length, i + 128));
        if (label) {
          opening = { index: start + i, end: "-----END " + label[0] };
          cursor = i + begin.length + label[0].length;
          break;
        }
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
    if (open) {
      if (!hasEnd) {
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
    }
    write(maskLogRecord(line, orderedSecrets(known)) + ending);
  };
  const enqueue = (text: string, known: Iterable<string>) => {
    let offset = 0;
    while (offset < text.length) {
      for (const value of known) pendingSecrets.add(value);
      const newline = text.indexOf("\n", offset);
      const end = newline === -1 ? text.length : newline;
      // Marker scanning keeps its own small tail and sees bytes beyond the text cap.
      scanMarkers(text.slice(offset, end));
      // Retain one character beyond the limit so the redactor can identify a cut token.
      pending += text.slice(offset, Math.min(end, offset + fieldLimit + 1 - pending.length));
      if (newline === -1) return;
      finish("\n");
      offset = newline + 1;
    }
  };
  return {
    push(chunk: string) {
      const known = currentDiagnosticSecrets();
      for (const value of heldSecrets) known.add(value);
      // Find incomplete matches in the raw text before replacing any overlapping shorter value.
      const text = held + chunk;
      let end = text.length;
      for (const value of known) {
        if (value.length < minimumKnownCredentialLength || !value.includes("\n")) continue;
        const first = value.charAt(0);
        let start = text.indexOf(first, Math.max(0, text.length - value.length + 1));
        while (start !== -1 && !value.startsWith(text.slice(start))) {
          start = text.indexOf(first, start + 1);
        }
        if (start !== -1) {
          end = Math.min(end, start);
        }
      }
      held = text.slice(end);
      heldSecrets = held ? [...known] : [];
      enqueue(
        maskLiterals(
          text.slice(0, end),
          orderedSecrets([...known].filter((value) => value.includes("\n"))),
        ),
        known,
      );
    },
    flush(ending = "\n") {
      enqueue(
        maskLiterals(held, orderedSecrets(heldSecrets.filter((value) => value.includes("\n")))),
        heldSecrets,
      );
      held = "";
      heldSecrets = [];
      if (pending) finish(ending);
      if (privateKey?.masked) write(privateKey.masked + ending);
      privateKey = undefined;
    },
  };
}

/** The file and the terminal receive the same projected text. */
export function diagnosticStdioCapture(append: (line: string) => void) {
  let forwarded = "";
  const writer = diagnosticLineWriter((line) => {
    forwarded += line;
    append(line);
  });
  const take = () => {
    const output = forwarded;
    forwarded = "";
    return output;
  };
  return {
    push(text: string) {
      writer.push(text);
      return take();
    },
    flush() {
      writer.flush();
      return take();
    },
  };
}
