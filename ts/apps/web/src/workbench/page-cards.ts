import type { PageRun, SessionView } from "@pe/agent-contracts/pea-session";
import type { ChatMessage } from "./transcript";

const runKey = (run: { thread: string; turn: string }) => JSON.stringify([run.thread, run.turn]);

/**
 * One run's cards as the host sent them, in place of the copy held, unless the held copy is
 * newer: a run's `revision` only grows, so an update older than the held one is a stale replay.
 */
export function applyPageRun(pages: readonly PageRun[] | undefined, update: PageRun): PageRun[] {
  const held = (pages ?? []).find((group) => runKey(group.run) === runKey(update.run));
  if (held && held.revision > update.revision) return [...(pages ?? [])];
  return [...(pages ?? []).filter((group) => group !== held), update];
}

/** Two sets of a chat's runs: each run keeps its newer copy, `over`'s on a tie. */
export const mergePageRuns = (
  base: readonly PageRun[] | undefined,
  over: readonly PageRun[] | undefined,
) => (over ?? []).reduce(applyPageRun, [...(base ?? [])]);

/**
 * Each run's Page cards sit after that run's last tool row (after its last row while it has none),
 * in journal order, then a count of any the host held back. The card is the journal's, not the
 * row's: the engine passes Pea no per-call id on Codex, so a card belongs to its turn.
 */
export function withPageCards(session: SessionView, messages: ChatMessage[]): ChatMessage[] {
  const groups = session.pages ?? [];
  if (groups.length === 0) return messages;
  const after = new Map<number, PageRun>();
  for (const group of groups) {
    const key = runKey(group.run);
    const rows = session.items.flatMap((item, index) =>
      item.run && runKey(item.run) === key ? [{ item, index }] : [],
    );
    const anchor = (rows.findLast(({ item }) => item.kind === "tool") ?? rows.at(-1))?.index;
    if (anchor !== undefined) after.set(anchor, group);
  }
  const row = (id: string, turnId: string, part: ChatMessage["parts"][number]): ChatMessage => ({
    id,
    role: "assistant",
    parts: [part],
    turnId,
    running: false,
  });
  return messages.flatMap((message, index) => {
    const group = after.get(index);
    if (!group) return [message];
    return [
      message,
      ...group.cards.map((card) => row(`page:${card.id}`, card.run.turn, { type: "page", card })),
      ...(group.more > 0
        ? [
            row(`page-more:${runKey(group.run)}`, group.run.turn, {
              type: "page-more",
              count: group.more,
            }),
          ]
        : []),
    ];
  });
}
