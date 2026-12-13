const sources = new Set<() => Iterable<string>>();
const construction = Symbol("registered credential");
export const minimumKnownCredentialLength = 8;
const slots = new Map<string, Secret>();
const credentials = new Map<string, Set<Secret>>();
const rotated = new Set<string>();

class Secret {
  readonly #slot: string;
  readonly #value: string;

  private constructor(slot: string, value: string, authority: symbol) {
    if (authority !== construction) throw new TypeError("Expected a registered credential");
    this.#slot = slot;
    this.#value = value;
  }

  static register(slot: string, value: string): Secret {
    const previous = slots.get(slot);
    if (previous && previous.#value === value) return previous;
    if (previous && previous.#value.length >= minimumKnownCredentialLength)
      rotated.add(previous.#value);
    releaseCredential(slot);
    const secret = new Secret(slot, value, construction);
    const handles = credentials.get(value) ?? new Set<Secret>();
    handles.add(secret);
    credentials.set(value, handles);
    slots.set(slot, secret);
    return secret;
  }

  static unwrap(value: unknown): string {
    if (
      typeof value !== "object" ||
      value === null ||
      !(#value in value) ||
      slots.get(value.#slot) !== value
    )
      throw new TypeError("Expected a live registered credential");
    return value.#value;
  }
}

export type { Secret };

/** Read a credential the host holds, including values it issues itself. */
function readCredential(slot: string, read: () => string): Secret;
function readCredential(slot: string, read: () => null): null;
function readCredential(slot: string, read: () => undefined): undefined;
function readCredential(slot: string, read: () => string | null): Secret | null;
function readCredential(slot: string, read: () => string | undefined): Secret | undefined;
function readCredential(
  slot: string,
  read: () => string | null | undefined,
): Secret | null | undefined;
function readCredential(slot: string, read: () => string | null | undefined) {
  const value = read();
  if (typeof value === "string") return Secret.register(slot, value);
  releaseCredential(slot);
  return value;
}

/** Resolve a presented value without adding it to the redaction inventory. */
const findCredential = (value: string | null | undefined) =>
  typeof value === "string" ? credentials.get(value)?.values().next().value : undefined;

/** An old scope cannot release a replacement published in the same slot. */
function releaseCredential(slot: string, expected?: Secret): void {
  const secret = slots.get(slot);
  if (!secret || (expected && secret !== expected)) return;
  const value = Secret.unwrap(secret);
  slots.delete(slot);
  const handles = credentials.get(value);
  if (handles && handles.delete(secret) && !handles.size) credentials.delete(value);
}

/** Only credential sinks may turn a registered value back into transport bytes. */
export const reveal = (value: Secret): string => Secret.unwrap(value);

function registerDiagnosticSecrets(source: () => Iterable<string>) {
  sources.add(source);
  return () => {
    sources.delete(source);
  };
}

const currentDiagnosticSecrets = () =>
  new Set([
    ...rotated,
    ...Array.from(credentials.keys()).filter(
      (value) => value.length >= minimumKnownCredentialLength,
    ),
    ...Array.from(sources).flatMap((source) => [...source()]),
  ]);

/** The live credential registry owns lookup as well as issuance and release. */
export const credentialRegistry = {
  read: readCredential,
  find: findCredential,
  release: releaseCredential,
};

/** Redaction shares one inventory with the owners that register retired credentials. */
export const diagnosticSecrets = {
  current: currentDiagnosticSecrets,
  register: registerDiagnosticSecrets,
};
