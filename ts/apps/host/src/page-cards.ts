import type { ActionReceipt } from "@pe/agent-contracts";
import {
  PAGE_CARDS_PER_RUN,
  SessionRef,
  type PageCard,
  type PageOutcome,
  type PageRun,
  type RunRef,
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

/** A Page publication's card from a journal row, or nothing for any other row. */
const projectCard = (row: Readonly<ActionReceipt>) =>
  row.key === "page.publish" ? pageCardOf(row) : undefined;

/**
 * Every Page card the journal holds, in journal (append) order, again on each journal change.
 * Projected from the live rows, so a capture's bytes are never copied. Action rows outlive the
 * journal's compaction, so this reads every Page publication ever recorded.
 */
export const observePageCards =
  (journal: Pick<ActionJournal, "observeProjected">) =>
  (listener: (cards: readonly PageCard[]) => void) =>
    journal.observeProjected(projectCard, listener);
export type PageCardSource = ReturnType<typeof observePageCards>;

/** The journal's cards once, as the journal on disk stands; rejects when it cannot be read. */
export const readPageCards = (journal: Pick<ActionJournal, "readProjected">) =>
  journal.readProjected(projectCard);

/** One run's cards before the host stamps them for a reader. */
export type RunCards = Omit<PageRun, "stamp">;

/**
 * One chat's cards, by run: only the runs it shows, each its newest `PAGE_CARDS_PER_RUN` cards in
 * journal order and a count of the earlier ones, so a reply's retries and final outcomes show. A
 * card speaks only of its own publication, so a change to one run never changes another's. One
 * still publishing when its run is no longer active is one the journal never settled.
 */
export function chatCards(
  cards: readonly PageCard[],
  runs: ReadonlySet<string>,
  active: ReadonlySet<string>,
) {
  const byRun = new Map<string, { run: RunRef; all: PageCard[] }>();
  for (const card of cards) {
    const key = runKey(card.run);
    if (!runs.has(key)) continue;
    const group = byRun.get(key);
    if (group) group.all.push(card);
    else byRun.set(key, { run: card.run, all: [card] });
  }
  return new Map(
    [...byRun].map(([key, { run, all }]): [string, RunCards] => {
      const shown = all.slice(-PAGE_CARDS_PER_RUN);
      return [
        key,
        {
          run,
          cards: shown.map((card) =>
            card.outcome.state === "publishing" && !active.has(key)
              ? { ...card, outcome: { state: "unconfirmed" } }
              : card,
          ),
          more: all.length - shown.length,
        },
      ];
    }),
  );
}
