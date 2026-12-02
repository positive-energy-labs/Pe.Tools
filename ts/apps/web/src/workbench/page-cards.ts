import type { PageRun, SessionItemsPage, SessionView } from "@pe/agent-contracts/pea-session";
import type { ChatMessage } from "./transcript";

const runKey = (run: { thread: string; turn: string }) => JSON.stringify([run.thread, run.turn]);

/**
 * A host update for one run, applied only when it is from the host start this reading's snapshot
 * came from and later in it than the copy held. An empty update drops the run's cards.
 */
export function applyPageUpdate(view: SessionView, update: PageRun): SessionView {
  if (update.stamp.epoch !== view.pageStamp?.epoch) return view;
  const held = view.pages?.find((group) => runKey(group.run) === runKey(update.run));
  if (held && held.stamp.seq >= update.stamp.seq) return view;
  return { ...view, pages: [...(view.pages ?? []).filter((group) => group !== held), update] };
}

/** Two readings' cards from one host start: each run keeps its later copy, `over`'s on a tie. */
export function mergePageRuns(
  base: readonly PageRun[] | undefined,
  over: readonly PageRun[] | undefined,
): PageRun[] {
  const byRun = new Map((base ?? []).map((group) => [runKey(group.run), group]));
  for (const copy of over ?? []) {
    const held = byRun.get(runKey(copy.run));
    if (!held || copy.stamp.seq >= held.stamp.seq) byRun.set(runKey(copy.run), copy);
  }
  return [...byRun.values()];
}

/**
 * The cards an older-messages page's rows show, or nothing when the page must be dropped. A
 * snapshot that covers every run is the whole card state, so the page's own copies go unused; one
 * that does not is current only with a page read since it, and an earlier page is dropped to be
 * loaded again. A reading with no stamp has no host journal behind it.
 */
export function earlierPages(
  older: typeof SessionItemsPage.Type,
  session: SessionView,
): PageRun[] | undefined {
  const snapshot = session.pageStamp;
  if (!snapshot || session.pagesComplete) return [...(session.pages ?? [])];
  return older.pageStamp.epoch === snapshot.epoch && older.pageStamp.seq >= snapshot.seq
    ? mergePageRuns(older.pages, session.pages)
    : undefined;
}

/**
 * Each run's Page cards sit after that run's last tool row (after its last row while it has none):
 * a count of the earlier ones the host held back, then the newest in journal order. The card is the journal's, not the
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
      ...(group.more > 0
        ? [
            row(`page-more:${runKey(group.run)}`, group.run.turn, {
              type: "page-more",
              count: group.more,
            }),
          ]
        : []),
      ...group.cards.map((card) => row(`page:${card.id}`, card.run.turn, { type: "page", card })),
    ];
  });
}
