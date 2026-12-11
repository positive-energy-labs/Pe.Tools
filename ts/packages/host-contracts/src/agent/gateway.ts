import { Brand, Option, Schema } from "effect";
import { redactDiagnosticText } from "./diagnostic-redaction.ts";

export function passesCredentialScreen(value: string, secrets: Iterable<string> = []): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return false;
  }
  return (
    redactDiagnosticText(value) === value &&
    redactDiagnosticText(decoded) === decoded &&
    Array.from(secrets).every(
      (secret) => !secret || !decoded.toLowerCase().includes(secret.toLowerCase()),
    )
  );
}

type ScreenedHost = string & Brand.Brand<"GatewayHost">;
const screenedHost = Brand.nominal<ScreenedHost>();
export type GatewayHost = ScreenedHost | "other";

export function gatewayHostForAudit(url: URL, secrets?: Iterable<string>): GatewayHost {
  const host = url.hostname;
  return /^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])$/i.test(host) && passesCredentialScreen(host, secrets)
    ? screenedHost(host)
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
