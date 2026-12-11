/** What the rules and inbox panes are handed of the route's Work: the document, its revision, the writer. */
import type { RouteStatePatch } from "@pe/host-contracts/agent";
import type { withStoredRulings } from "@pe/ducts-domain/rulings";

type DuctWork = NonNullable<Parameters<typeof withStoredRulings>[0]>;

export interface LossesWork {
  doc: DuctWork | null;
  revision: number | null;
  write: (
    patches: RouteStatePatch[],
    expectedRevision?: number,
    context?: { press: string },
  ) => Promise<{ readonly code?: string; readonly message: string } | null>;
}
