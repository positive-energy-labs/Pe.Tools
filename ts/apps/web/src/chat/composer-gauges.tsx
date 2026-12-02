// The composer box's edge gauges, from the session's own facts: the context window on the top edge,
// the subagents on the left. Each opens its detail at its own mark.
import type { SessionRef, SessionView } from "@pe/agent-contracts/pea-session";
import { EdgeGauge, type GaugePip } from "@pe/kit/lang/edge-gauge";
import { emptyListState, useList } from "@pe/kit/lang/collection";
import { PlainList } from "@pe/kit/lang/list-view";
import { Scroll } from "@pe/kit/lang/scroll";

/** The context window in words; no window means no share, never a guessed one. */
export function contextReading(usage: SessionView["usage"]) {
  if (!usage) return { hint: "Context use unavailable", word: "context —" };
  const { used, window: capacity } = usage;
  if (!capacity)
    return {
      hint: `${used.toLocaleString()} tokens, window unknown`,
      word: `${used.toLocaleString()} tok`,
    };
  const share = Math.min(1, used / capacity);
  const percent = Math.round(share * 100);
  return {
    share,
    hint: `${used.toLocaleString()} of ${capacity.toLocaleString()} tokens (${percent}%)`,
    word: `context ${percent}%`,
  };
}

export function ContextGauge({
  usage,
  open,
  onOpenChange,
}: {
  usage: SessionView["usage"];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { share, hint } = contextReading(usage);
  return (
    <EdgeGauge
      edge="top"
      share={share}
      label="Context window"
      hint={hint}
      open={open}
      onOpenChange={onOpenChange}
    >
      <p className="m-0 px-1 py-0.5 face-mono t-small">{hint}</p>
    </EdgeGauge>
  );
}

type Child = SessionView["children"][number];
const TONE: Partial<Record<Child["phase"], GaugePip["tone"]>> = {
  starting: "pea",
  running: "pea",
  waiting: "caution",
  queued: "caution",
  failed: "alarm",
};
const childKey = (child: Child) => child.ref;
const childSearch = (child: Child) => ({ text: [child.title] });

/** "2 running of 3": what the status line and the gauge's hover say. */
export function subagentWord(children: readonly Child[]) {
  const running = children.filter(({ phase }) => TONE[phase] === "pea").length;
  return children.length ? `${running}/${children.length} subagents` : "0 subagents";
}

export function SubagentGauge({
  children,
  open,
  onOpenChange,
  onOpen,
}: {
  children: SessionView["children"];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpen: (ref: SessionRef) => void;
}) {
  const running = children.filter(({ phase }) => TONE[phase] === "pea").length;
  const list = useList({
    items: children,
    keyOf: childKey,
    search: childSearch,
    state: emptyListState(),
    onPick: (child) => {
      onOpenChange(false);
      onOpen(child.ref);
    },
  });
  if (!children.length) return null;
  return (
    <EdgeGauge
      edge="left"
      pips={children.map(({ ref, phase }) => ({ key: ref, tone: TONE[phase] }))}
      label="Subagents"
      hint={`${children.length} subagents, ${running} running`}
      open={open}
      onOpenChange={onOpenChange}
    >
      <Scroll maxHeight="min(24vh, calc(var(--item-h) * 7))">
        <PlainList
          list={list}
          aria-label="Subagents"
          columns={{ label: "Subagents", meta: `${running} running` }}
          empty={{ message: "No subagents", exit: "Subagents appear here when Pea starts one" }}
          row={({ title, phase }) => ({ label: title, aside: phase })}
        />
      </Scroll>
    </EdgeGauge>
  );
}
