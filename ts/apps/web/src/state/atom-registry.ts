import * as AtomRegistry from "effect/reactivity/AtomRegistry";

/** The application's sole Atom registry, shared across the React tree and non-React stores. */
export const appAtomRegistry = AtomRegistry.make();
