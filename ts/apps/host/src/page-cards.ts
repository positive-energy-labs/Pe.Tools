import type { ActionReceipt } from "@pe/agent-contracts";
import { SessionRef, type PageCard, type PageOutcome } from "@pe/agent-contracts/pea-session";
import { pagePublicationSchema, pageRefusalCodes } from "@pe/host-contracts/pe-api";
import { z } from "zod";
import type { ActionJournal } from "./action-journal.ts";

/** What a card needs from a succeeded publication's result; the PNG bytes it may carry are not. */
const published = z.object({
  capture: z.object({
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    width: z.number(),
    height: z.number(),
  }),
});

/**
 * A Page publication's card, read from its own journal row and nothing else. Only a publish Pea
 * made inside a run has one: the run is where the transcript draws it.
 */
export function pageCardOf(row: ActionReceipt): PageCard | undefined {
  if (row.key !== "page.publish" || row.caller.kind !== "pea" || !row.caller.run) return;
  const input = pagePublicationSchema.safeParse(row.input);
  if (!input.success) return;
  return {
    id: row.id,
    run: { thread: SessionRef.make(row.caller.run.thread), turn: row.caller.run.turn },
    slug: input.data.slug,
    title: input.data.title,
    outcome: outcomeOf(row),
  };
}

/** Each sentence the card says is one this row proves; anything less sure says so. */
function outcomeOf(row: ActionReceipt): PageOutcome {
  // The file is written only in the run step, after preparation (check, then capture) is ready.
  const unwritten = row.prepared.state === "unprepared";
  switch (row.state) {
    case "running":
      return { state: "publishing" };
    case "succeeded": {
      const result = published.safeParse(row.result);
      return result.success
        ? { state: "published", capture: result.data.capture }
        : { state: "uncertain", detail: "The journal's record of this publication is unreadable." };
    }
    case "failed": {
      const code = row.refusal?.kind === "domain" ? row.refusal.code : undefined;
      const phase =
        code === pageRefusalCodes.check
          ? "check"
          : code === pageRefusalCodes.capture
            ? "capture"
            : undefined;
      if (phase) return { state: "refused", phase, detail: row.error };
      // `stale`: the Page's file changed between admission and the write; 409 is the write's own
      // compare-and-swap refusing for the same reason.
      if (row.refusal?.kind === "stale" || (!unwritten && row.status === 409))
        return { state: "conflict", detail: row.error };
      if (unwritten || row.notDispatched) return { state: "refused", detail: row.error };
      return { state: "failed", detail: row.error };
    }
    case "cancelled":
      return unwritten || row.notDispatched
        ? { state: "stopped" }
        : { state: "uncertain", detail: row.error };
    case "unknown":
    case "incomplete":
      return { state: "uncertain", detail: row.error };
  }
}

/**
 * Every Page card the journal holds, in the order the journal recorded them, again on each
 * journal change. Bounded by the journal's own retention (`RETAIN_RECEIPTS`, 10,000 rows): a
 * publication older than that has no row and so no card.
 */
export const observePageCards =
  (journal: Pick<ActionJournal, "observe">) => (listener: (cards: readonly PageCard[]) => void) =>
    journal.observe(undefined, undefined, (rows) => {
      if (!("value" in rows)) return;
      listener(
        rows.value
          .filter((row) => row.key === "page.publish")
          .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
          .flatMap((row) => pageCardOf(row) ?? []),
      );
    });
export type PageCardSource = ReturnType<typeof observePageCards>;
