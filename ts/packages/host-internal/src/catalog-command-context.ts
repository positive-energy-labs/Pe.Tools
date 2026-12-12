import { Context } from "effect";
// Private host provenance. Public payloads and headers never populate this scope.
/**
 * The command an owned attempt's fiber runs for; the dispatcher reads it from the fiber. It is the
 * only carrier (ADR 0029 rule 2, P-009): Promise code that needs it takes it as an argument.
 */
export const CatalogCommand = Context.Reference<string | undefined>("pe/CatalogCommand", {
  defaultValue: () => undefined,
});
