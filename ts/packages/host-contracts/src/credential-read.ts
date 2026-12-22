const construction = Symbol("registered credential");
export const minimumKnownCredentialLength = 8;
const slots = new Map<string, Secret>();
// Delayed diagnostics and receipt retries can outlive a rotation or a terminal context.
const retired = new Set<string>();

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
    if (previous) Secret.retire(slot, previous);
    const secret = new Secret(slot, value, construction);
    slots.set(slot, secret);
    return secret;
  }

  static retire(this: void, slot: string, expected: Secret) {
    if (slots.get(slot) !== expected) return;
    if (expected.#value.length >= minimumKnownCredentialLength) retired.add(expected.#value);
    slots.delete(slot);
  }

  /** Only live slots participate. Looking up presented bytes never registers them. */
  static find(this: void, value: string | null | undefined) {
    if (typeof value !== "string") return;
    for (const secret of slots.values()) if (secret.#value === value) return secret;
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
function readCredential<T extends string | null | undefined>(
  slot: string,
  read: () => T,
): T extends string ? Secret : T;
function readCredential(slot: string, read: () => string | null | undefined) {
  const value = read();
  if (typeof value === "string") return Secret.register(slot, value);
  releaseCredential(slot);
  return value;
}

/** An old scope cannot release a replacement published in the same slot. */
function releaseCredential(slot: string, expected?: Secret): void {
  if (!expected || slots.get(slot) === expected) slots.delete(slot);
}

/** Only credential sinks may turn a registered value back into transport bytes. */
export const reveal = (value: Secret): string => Secret.unwrap(value);

export const credentialRegistry = {
  read: readCredential,
  find: Secret.find,
  release: releaseCredential,
  retire: Secret.retire,
};

export const diagnosticSecrets = {
  current() {
    const known = new Set(retired);
    for (const secret of slots.values()) {
      const value = Secret.unwrap(secret);
      if (value.length >= minimumKnownCredentialLength) known.add(value);
    }
    return known;
  },
};
