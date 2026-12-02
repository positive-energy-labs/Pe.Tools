const credentials = new Set<string>();
const sources = new Set<() => Iterable<string>>();

/** Admit a credential from storage, a wire field, or a generator before returning it. */
export function readCredential<A extends string | null | undefined>(read: () => A): A {
  const value = read();
  if (value && value.length >= 12) credentials.add(value);
  return value;
}

export function registerDiagnosticSecrets(source: () => Iterable<string>) {
  sources.add(source);
  return () => {
    sources.delete(source);
  };
}

export const currentDiagnosticSecrets = () =>
  new Set([...credentials, ...Array.from(sources).flatMap((source) => [...source()])]);
