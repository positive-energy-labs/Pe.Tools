import type { SessionRef, SessionView } from "@pe/agent-contracts/pea-session";
import { emptyListState, useList } from "@pe/kit/lang/collection";
import { PlainList } from "@pe/kit/lang/list-view";
import { Scroll } from "@pe/kit/lang/scroll";

type Child = SessionView["children"][number];
const childKey = (child: Child) => child.ref;
const childSearch = (child: Child) => ({ text: [child.title] });

export function SessionLineage({
  children,
  open,
}: {
  children: SessionView["children"];
  open: (ref: SessionRef) => void;
}) {
  const running = children.filter(({ phase }) => phase === "running").length;
  const list = useList({
    items: children,
    keyOf: childKey,
    search: childSearch,
    state: emptyListState(),
    onPick: (child) => open(child.ref),
  });
  return (
    <Scroll maxHeight="min(24vh, calc(var(--item-h) * 7))">
      <PlainList
        list={list}
        aria-label="Lineage"
        columns={{ label: "Lineage", meta: `${running} running` }}
        empty={{ message: "No child sessions", exit: "Child sessions appear here when started" }}
        row={({ title, phase }) => ({ label: title, aside: phase })}
      />
    </Scroll>
  );
}
