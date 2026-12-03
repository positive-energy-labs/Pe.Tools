import type { ActionReceipt } from "@pe/agent-contracts";
import {
  PE_TOOL_SERVER,
  type Item,
  type PageCard,
  type PageOutcome,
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

/** A tool call's place: its run and the engine's own id for it. Nothing else joins a card. */
export const callKey = (run: { thread: string; turn: string }, engineCallId: string) =>
  JSON.stringify([run.thread, run.turn, engineCallId]);
export const runKey = (run: { thread: string; turn: string }) =>
  JSON.stringify([run.thread, run.turn]);

/**
 * A Page publication's card, read from its own journal row and nothing else, under the call that
 * made it. A row with no engine call id (a CLI or external caller, an engine that sent none, a row
 * written before the id was recorded) has no card: its tool item shows as a plain tool.
 */
export function pageCardOf(
  row: Readonly<ActionReceipt>,
): { call: string; card: PageCard } | undefined {
  if (row.key !== "page.publish" || row.caller.kind !== "pea") return;
  const { run } = row.caller;
  if (!run?.engineCallId) return;
  const input = pagePublicationSchema.safeParse(row.input);
  if (!input.success) return;
  return {
    call: callKey(run, run.engineCallId),
    card: { id: row.id, slug: input.data.slug, title: input.data.title, outcome: outcomeOf(row) },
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

const ambiguous = Object.freeze({ ambiguous: true as const });
/** A call's card, or the mark that more than one journal row claims that call. */
export type CallCard = PageCard | typeof ambiguous;
/** The journal's cards by call, or `undefined` while the journal on disk cannot be read. */
export type CallCards = ReadonlyMap<string, CallCard> | undefined;
/**
 * One call publishes once. Pea's shell holds its run's token and can present any call id inside
 * that run, so two rows claiming one call vouch for neither: no row wins, the call shows no card.
 */
const byCall = (rows: { call: string; card: PageCard }[]) => {
  const cards = new Map<string, CallCard>();
  for (const { call, card } of rows) cards.set(call, cards.has(call) ? ambiguous : card);
  return cards;
};

/**
 * The journal's cards by call, again on each journal change. Projected from the live rows, so a
 * capture's bytes are never copied. Action rows outlive the journal's compaction.
 */
export const observePageCards =
  (journal: Pick<ActionJournal, "observeProjected">) => (listener: (cards: CallCards) => void) =>
    journal.observeProjected(pageCardOf, (rows) => listener(rows && byCall(rows)));
export type PageCardSource = ReturnType<typeof observePageCards>;

/** The journal's cards once, as the journal on disk stands; rejects when it cannot be read. */
export const readPageCards = async (journal: Pick<ActionJournal, "readProjected">) =>
  byCall(await journal.readProjected(pageCardOf));

/** Pea's own `pe_do`: a name counts only together with the server that offered it. */
const isPeDo = (item: Extract<Item, { kind: "tool" }>) =>
  item.server === PE_TOOL_SERVER && item.name === "pe_do";
const pageAsk = z.object({ kind: z.literal("page") });
/** A tool call that asked to publish a Page, by its own input: where an unreadable journal says so. */
const publishesPage = (item: Extract<Item, { kind: "tool" }>) =>
  isPeDo(item) && pageAsk.safeParse(item.input).success;

/**
 * A transcript item with the Page card its call made, joined only on the run and the engine's
 * call id, and only on a `pe_do` call. A publish still open when its run is no longer active is
 * one the journal never settled. While the journal cannot be read, a Page publish says so instead
 * of showing any card.
 */
export function withPage(item: Item, cards: CallCards, active: ReadonlySet<string>): Item {
  if (item.kind !== "tool" || !item.engineCallId || !isPeDo(item)) return item;
  if (!cards) return publishesPage(item) ? { ...item, page: { unreadable: true } } : item;
  const card = cards.get(callKey(item.run, item.engineCallId));
  if (!card) return item;
  if ("ambiguous" in card) return { ...item, page: card };
  return {
    ...item,
    page:
      card.outcome.state === "publishing" && !active.has(runKey(item.run))
        ? { ...card, outcome: { state: "unconfirmed" } }
        : card,
  };
}
