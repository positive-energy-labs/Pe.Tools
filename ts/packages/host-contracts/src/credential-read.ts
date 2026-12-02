const credentials = new Set<string>();
const sources = new Set<() => Iterable<string>>();
declare const secret: unique symbol;
export type Secret = { readonly [secret]: true };

/** Admit a credential from storage, a wire field, or a generator before returning it. */
export function readCredential<A extends string | null | undefined>(
  read: () => A,
): A extends string ? Secret : A {
  const value = read();
  if (value && value.length >= 12) credentials.add(value);
  return value as unknown as A extends string ? Secret : A;
}

/** Only credential sinks may turn a registered value back into transport bytes. */
export const reveal = (value: Secret): string => value as unknown as string;

export function registerDiagnosticSecrets(source: () => Iterable<string>) {
  sources.add(source);
  return () => {
    sources.delete(source);
  };
}

export const currentDiagnosticSecrets = () =>
  new Set([...credentials, ...Array.from(sources).flatMap((source) => [...source()])]);
