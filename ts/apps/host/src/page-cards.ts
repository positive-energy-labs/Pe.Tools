import type { ActionReceipt } from "@pe/agent-contracts";
import {
  PAGE_CARDS_PER_RUN,
  SessionRef,
  type PageCard,
  type PageOutcome,
  type PageRun,
} from "@pe/agent-contracts/pea-session";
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
export function pageCardOf(row: Readonly<ActionReceipt>): PageCard | undefined {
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

/** A host error can carry a whole stack; the card keeps its head. */
const DETAIL_MAX = 4_000;
const detail = (error: string) =>
  error.length > DETAIL_MAX ? `${error.slice(0, DETAIL_MAX)}…` : error;

/** Each sentence the card says is one this row proves; anything less sure says so. */
function outcomeOf(row: Readonly<ActionReceipt>): PageOutcome {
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
      if (phase) return { state: "refused", phase, detail: detail(row.error) };
      // `stale`: the Page's file changed between admission and the save; `page.changed` is the
      // save's own compare-and-swap refusing for that reason; `page.claimed`, a second home's
      // claim on the name. Any other refusal at the save is one the journal does not name.
      if (row.refusal?.kind === "stale" || code === pageRefusalCodes.changed)
        return { state: "conflict", reason: "changed", detail: detail(row.error) };
      if (code === pageRefusalCodes.claimed)
        return { state: "conflict", reason: "claimed", detail: detail(row.error) };
      if (!unwritten && row.status === 409)
        return { state: "conflict", reason: "other", detail: detail(row.error) };
      if (unwritten || row.notDispatched) return { state: "refused", detail: detail(row.error) };
      return { state: "failed", detail: detail(row.error) };
    }
    case "cancelled":
      return unwritten || row.notDispatched
        ? { state: "stopped" }
        : { state: "uncertain", detail: detail(row.error) };
    case "unknown":
    case "incomplete":
      return { state: "uncertain", detail: detail(row.error) };
  }
}

export const runKey = (run: { thread: string; turn: string }) =>
  JSON.stringify([run.thread, run.turn]);

/** A card with its row's durable revision. */
export type JournalCard = { card: PageCard; revision: number };

/**
 * Every Page card the journal holds, in journal (append) order, again on each journal change.
 * Projected from the live rows, so a capture's bytes are never copied. Action rows outlive the
 * journal's compaction, so this reads every Page publication ever recorded.
 */
export const observePageCards =
  (journal: Pick<ActionJournal, "observeProjected">) =>
  (listener: (cards: readonly JournalCard[]) => void) =>
    journal.observeProjected((row, revision) => {
      const card = row.key === "page.publish" ? pageCardOf(row) : undefined;
      return card && { card, revision };
    }, listener);
export type PageCardSource = ReturnType<typeof observePageCards>;

/** The journal's cards once, as they stand now. */
export const pageCardsNow = (source: PageCardSource) =>
  new Promise<readonly JournalCard[]>((resolve) => {
    const release = source((cards) => {
      release();
      resolve(cards);
    });
  });

/**
 * One chat's cards, by run: only the runs it shows, each its first `PAGE_CARDS_PER_RUN` cards in
 * journal order and a count of the rest. A card speaks only of its own publication, so a change to
 * one run never changes another's. One still publishing when its run is no longer active is one
 * the journal never settled.
 */
export function chatCards(
  cards: readonly JournalCard[],
  runs: ReadonlySet<string>,
  active: ReadonlySet<string>,
) {
  const byRun = new Map<string, PageRun>();
  for (const { card, revision } of cards) {
    const key = runKey(card.run);
    if (!runs.has(key)) continue;
    const group = byRun.get(key) ?? { run: card.run, revision: 0, cards: [], more: 0 };
    const outcome: PageOutcome =
      card.outcome.state === "publishing" && !active.has(key)
        ? { state: "unconfirmed" }
        : card.outcome;
    byRun.set(key, {
      ...group,
      // A run's revision sums its rows' revisions: a new row or a newer row only adds.
      revision: group.revision + revision,
      ...(group.cards.length < PAGE_CARDS_PER_RUN
        ? { cards: [...group.cards, { ...card, outcome }] }
        : { more: group.more + 1 }),
    });
  }
  return byRun;
}
