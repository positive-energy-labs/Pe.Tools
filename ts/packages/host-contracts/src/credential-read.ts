const sources = new Set<() => Iterable<string>>();
const construction = Symbol("registered credential");
export const minimumKnownCredentialLength = 8;
const slots = new Map<string, Secret>();
const credentials = new Map<string, { secret: Secret; owners: Set<string> }>();

class Secret {
  readonly #value: string;

  private constructor(value: string, authority: symbol) {
    if (authority !== construction) throw new TypeError("Expected a registered credential");
    this.#value = value;
  }

  static register(slot: string, value: string): Secret {
    const known = credentials.get(value);
    if (known?.owners.has(slot)) return known.secret;
    releaseCredential(slot);
    const entry = known ?? { secret: new Secret(value, construction), owners: new Set<string>() };
    entry.owners.add(slot);
    credentials.set(value, entry);
    slots.set(slot, entry.secret);
    return entry.secret;
  }

  static unwrap(value: unknown): string {
    if (typeof value !== "object" || value === null || !(#value in value))
      throw new TypeError("Expected a registered credential");
    return value.#value;
  }
}

export type { Secret };

/** Read a credential the host holds, including values it issues itself. */
export function readCredential(slot: string, read: () => string): Secret;
export function readCredential(slot: string, read: () => null): null;
export function readCredential(slot: string, read: () => undefined): undefined;
export function readCredential(slot: string, read: () => string | null): Secret | null;
export function readCredential(slot: string, read: () => string | undefined): Secret | undefined;
export function readCredential(
  slot: string,
  read: () => string | null | undefined,
): Secret | null | undefined;
export function readCredential(slot: string, read: () => string | null | undefined) {
  const value = read();
  if (typeof value === "string") return Secret.register(slot, value);
  releaseCredential(slot);
  return value;
}

/** Resolve a presented value without adding it to the redaction inventory. */
export const findCredential = (value: string | null | undefined) =>
  typeof value === "string" ? credentials.get(value)?.secret : undefined;

/** An old scope cannot release a replacement published in the same slot. */
export function releaseCredential(slot: string, expected?: Secret): void {
  const secret = slots.get(slot);
  if (!secret || (expected && secret !== expected)) return;
  slots.delete(slot);
  const value = Secret.unwrap(secret);
  const entry = credentials.get(value);
  if (entry && entry.owners.delete(slot) && !entry.owners.size) credentials.delete(value);
}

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
    ...Array.from(credentials.keys()).filter(
      (value) => value.length >= minimumKnownCredentialLength,
    ),
    ...Array.from(sources).flatMap((source) => [...source()]),
  ]);
