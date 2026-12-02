const sources = new Set<() => Iterable<string>>();
const construction = Symbol("registered credential");
const credentials = new Map<string, Secret>();

class Secret {
  readonly #value: string;

  private constructor(value: string, authority: symbol) {
    if (authority !== construction) throw new TypeError("Expected a registered credential");
    this.#value = value;
  }

  static register(value: string): Secret {
    const known = credentials.get(value);
    if (known) return known;
    const secret = new Secret(value, construction);
    credentials.set(value, secret);
    return secret;
  }

  static unwrap(value: unknown): string {
    if (typeof value !== "object" || value === null || !(#value in value))
      throw new TypeError("Expected a registered credential");
    return value.#value;
  }
}

export type { Secret };

/** Read a credential the host holds, including values it issues itself. */
export function readCredential(read: () => string): Secret;
export function readCredential(read: () => null): null;
export function readCredential(read: () => undefined): undefined;
export function readCredential(read: () => string | null): Secret | null;
export function readCredential(read: () => string | undefined): Secret | undefined;
export function readCredential(read: () => string | null | undefined): Secret | null | undefined;
export function readCredential(read: () => string | null | undefined) {
  const value = read();
  return typeof value === "string" ? Secret.register(value) : value;
}

/** Resolve a presented value without adding it to the redaction inventory. */
export const findCredential = (value: string | null | undefined) =>
  typeof value === "string" ? credentials.get(value) : undefined;

/** Only credential sinks may turn a registered value back into transport bytes. */
export const reveal = (value: Secret): string => Secret.unwrap(value);

export function registerDiagnosticSecrets(source: () => Iterable<string>) {
  sources.add(source);
  return () => {
    sources.delete(source);
  };
}

export const currentDiagnosticSecrets = () =>
  new Set([
    ...Array.from(credentials.keys()).filter((value) => value.length >= 12),
    ...Array.from(sources).flatMap((source) => [...source()]),
  ]);
