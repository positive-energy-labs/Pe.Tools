import { emitRuntimeTrace } from "./trace-port.ts";

export type Basis = Readonly<{ incarnation: number; epoch: number; rev: number }>;

export function basis(incarnation: number, epoch: number, rev: number): Basis {
  if (![incarnation, epoch, rev].every((value) => Number.isSafeInteger(value) && value >= 0))
    throw new RangeError("Basis coordinates must be nonnegative safe integers");
  return Object.freeze({ incarnation, epoch, rev });
}

/** Only compare revisions already scoped to the same authority and lifetime. */
export const revisionBasis = (revision: number): Basis => basis(0, 0, revision);

/** Compare revisions within an existing Work or publication scope. */
export const compareRevision = (a: number, b: number): number => a - b;

export function compareBasis(a: Basis, b: Basis): number {
  return (
    compareRevision(a.incarnation, b.incarnation) ||
    compareRevision(a.epoch, b.epoch) ||
    compareRevision(a.rev, b.rev)
  );
}

export type ReadingOutcome<T, E> =
  | { readonly kind: "success"; readonly value: T }
  | { readonly kind: "failure"; readonly error: E };

type Reading<T, E> = ReadingOutcome<T, E> & { readonly basis: Basis };

/** One ratchet per domain. A strictly newer delivery replaces the whole reading. */
export function createBasisRatchet<T, E = unknown>() {
  let current: Reading<T, E> | null = null;
  const ratchet = {
    read: () => current,
    offer(incoming: Basis, outcome: ReadingOutcome<T, E>): Reading<T, E> | null {
      const stamp = basis(incoming.incarnation, incoming.epoch, incoming.rev);
      const previous = current;
      const reading =
        previous !== null && compareBasis(stamp, previous.basis) <= 0
          ? previous
          : Object.freeze({ ...outcome, basis: stamp });
      current = reading;
      emitRuntimeTrace(ratchet, () => ({
        kind: "basis",
        incoming: { basis: stamp, kind: outcome.kind },
        current: { basis: reading.basis, kind: reading.kind },
      }));
      return reading === previous ? null : reading;
    },
  };
  return ratchet;
}
