import type { PageCard, SessionView } from "@pe/agent-contracts/pea-session";
import type { ChatMessage } from "./transcript";

const runKey = (run: { thread: string; turn: string }) => JSON.stringify([run.thread, run.turn]);
/** The id a card's own row registers under, so a folded earlier card can jump to it. */
const pageCardMessageId = (card: PageCard) => `page:${card.id}`;

/**
 * Two sets of cards for one chat, by run: `over`'s cards replace `base`'s for each run it carries.
 * The host sends a run's cards whole, so a run's newer set is its only set.
 */
export function mergePageRuns(
  base: readonly PageCard[] | undefined,
  over: readonly PageCard[] | undefined,
): PageCard[] {
  const fresh = new Set((over ?? []).map((card) => runKey(card.run)));
  return [...(base ?? []).filter((card) => !fresh.has(runKey(card.run))), ...(over ?? [])];
}

/** One run's cards, as the host's change for that run says, in place of whatever it had. */
export const withRunCards = (
  pages: readonly PageCard[] | undefined,
  run: PageCard["run"],
  cards: readonly PageCard[],
) => [...(pages ?? []).filter((card) => runKey(card.run) !== runKey(run)), ...cards];

/**
 * Each run's Page cards sit after that run's last tool row (after its last row while it has none),
 * in journal order. The card is the journal's, not the row's: the engine passes Pea no per-call
 * id on Codex, so a card belongs to its turn. Which publication of a Page is the latest is the
 * host's to say (`latest`); an earlier one points at the latest when this chat has it loaded.
 */
export function withPageCards(session: SessionView, messages: ChatMessage[]): ChatMessage[] {
  const cards = session.pages ?? [];
  if (cards.length === 0) return messages;
  const after = new Map<number, PageCard[]>();
  for (const [key, group] of Map.groupBy(cards, (card) => runKey(card.run))) {
    const rows = session.items.flatMap((item, index) =>
      item.run && runKey(item.run) === key ? [{ item, index }] : [],
    );
    const anchor = (rows.findLast(({ item }) => item.kind === "tool") ?? rows.at(-1))?.index;
    if (anchor !== undefined) after.set(anchor, group);
  }
  const latest = new Map(
    cards.flatMap((card) =>
      card.outcome.state === "published" && card.outcome.latest ? [[card.slug, card]] : [],
    ),
  );
  return messages.flatMap((message, index) => [
    message,
    ...(after.get(index) ?? []).map((card) => {
      const later = card.outcome.state === "published" && !card.outcome.latest;
      const target = later ? latest.get(card.slug) : undefined;
      return {
        id: pageCardMessageId(card),
        role: "assistant" as const,
        parts: [
          {
            type: "page" as const,
            card,
            ...(target && { laterId: pageCardMessageId(target) }),
          },
        ],
        turnId: card.run.turn,
        running: false,
      };
    }),
  ]);
}
