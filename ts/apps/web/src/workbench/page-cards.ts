import type { PageRun, SessionItemsPage, SessionView } from "@pe/agent-contracts/pea-session";
import type { ChatMessage } from "./transcript";

const runKey = (run: { thread: string; turn: string }) => JSON.stringify([run.thread, run.turn]);

/**
 * A host update for one run, applied only when it is from the host start this reading's snapshot
 * came from and later than both that snapshot and the copy held. An empty update drops the run's
 * cards.
 */
export function applyPageUpdate(view: SessionView, update: PageRun): SessionView {
  const floor = view.pageStamp;
  if (update.stamp.epoch !== floor?.epoch || update.stamp.seq <= floor.seq) return view;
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

/** Whether a page of earlier messages was read before the reading's snapshot, so must be read again. */
export function readBefore(page: typeof SessionItemsPage.Type, session: SessionView): boolean {
  const floor = session.pageStamp;
  return !!floor && (page.pageStamp.epoch !== floor.epoch || page.pageStamp.seq < floor.seq);
}

/**
 * Held cards brought current by a page read again: each run its rows reach takes the later of the
 * two copies (none, when the page has none and is later); a run it does not reach keeps its own.
 */
export function withReread(
  held: readonly PageRun[],
  page: typeof SessionItemsPage.Type,
): PageRun[] {
  const reached = new Set(page.items.flatMap(({ run }) => (run ? [runKey(run)] : [])));
  return mergePageRuns(
    held.filter(({ run, stamp }) => !reached.has(runKey(run)) || stamp.seq > page.pageStamp.seq),
    page.pages,
  );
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
