import { Option, Schema } from "effect";

// Match credentials embedded in labels as well as stand-alone tokens.
const credential =
  /(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA)[\w-]{4,}|eyJ[\w-]+\.[\w-]+\.[\w-]+|\b(?:bearer\s+|(?:api[-_ ]?key|token|secret|password|credential)\s*[:=]\s*)\S/i;

export function passesCredentialScreen(value: string, secrets: Iterable<string> = []): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return false;
  }
  return (
    !credential.test(value) &&
    !credential.test(decoded) &&
    Array.from(secrets).every(
      (secret) => !secret || !decoded.toLowerCase().includes(secret.toLowerCase()),
    )
  );
}

declare const gatewayHost: unique symbol;
export type GatewayHost = (string & { readonly [gatewayHost]: true }) | "other";

export function gatewayHostForAudit(url: URL, secrets?: Iterable<string>): GatewayHost {
  const host = url.hostname;
  return /^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])$/i.test(host) && passesCredentialScreen(host, secrets)
    ? (host as GatewayHost)
    : "other";
}

const origin = Schema.String.check(
  Schema.makeFilter((value) => {
    const url = URL.parse(value);
    return (
      !!url &&
      /^https?:$/.test(url.protocol) &&
      url.origin === value &&
      gatewayHostForAudit(url) !== "other"
    );
  }),
).pipe(Schema.brand("GatewayOrigin"));
export const GatewayDisplay = Schema.Union([origin, Schema.Literal("other")]);
export type GatewayDisplay = typeof GatewayDisplay.Type;
const decodeOrigin = Schema.decodeUnknownOption(origin);

/** The address safe to present to a person. Raw addresses stay inside routing and storage. */
export function projectGatewayOrigin(raw: string, secrets?: Iterable<string>): GatewayDisplay {
  const url = URL.parse(raw);
  return url && gatewayHostForAudit(url, secrets) !== "other"
    ? Option.getOrElse(decodeOrigin(url.origin), () => "other" as const)
    : "other";
}
