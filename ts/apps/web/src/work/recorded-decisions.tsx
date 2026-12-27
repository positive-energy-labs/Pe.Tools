import { useEffect, useRef, useState } from "react";
import {
  decisionKey,
  decisionsReadingSchema,
  linkedElement,
  uniqueIdSchema,
  type CellAnchor,
  type DecisionKey,
  type DecisionsReading,
  type ExecutionTarget,
  type SourceRevision,
} from "@pe/host-contracts/agent";
import { decode } from "@pe/host-contracts/agent/subject-ref";
import { Decisions, type RecordInput } from "@pe/web-kernel/decisions";
import { Input, OutcomeLine } from "@pe/ui/write";
import { feed, type FeedClient } from "./feed";
import { sendOnce } from "./use-command";

export function onDecisionsMoved(
  reread: () => void,
  set = "",
  source: FeedClient = feed,
): () => void {
  return source.subscribe({
    fact: ({ event }) => {
      if (
        (event.kind === "command" &&
          event.state === "succeeded" &&
          (event.key === "decisions.record" || event.key === "decisions.seed")) ||
        (event.kind === "reading" && event.dep.includes(`.pe/decisions/${set}`))
      )
        reread();
    },
    gap: reread,
  });
}

export const recordDecision =
  (target: ExecutionTarget | null, place: object = {}) =>
  async (input: RecordInput) => {
    if (!target) return "Choose a model first.";
    const outcome = await sendOnce("decisions.record", target, { ...place, ...input });
    return outcome.kind === "done"
      ? null
      : outcome.kind === "failed"
        ? outcome.error
        : "This window stopped waiting. Read the decisions again before recording.";
  };

export function RecordedDecisions({
  target,
  folder,
  set,
  about,
  cellAnchorOf,
  revisedSources,
  onReturnToCell,
}: {
  target: ExecutionTarget;
  folder?: string;
  set?: string;
  about?: { readonly key: DecisionKey; readonly label: string };
  cellAnchorOf?: (key: DecisionKey) => CellAnchor | null | undefined;
  revisedSources?: readonly SourceRevision[];
  onReturnToCell?: (cell: CellAnchor) => void;
}) {
  const latest = useRef(0);
  const [reading, setReading] = useState<DecisionsReading>();
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [text, setText] = useState("");
  const place = folder ? { folder, set } : {};
  const record = recordDecision(target, place);
  const read = async () => {
    const asked = ++latest.current;
    const outcome = await sendOnce("decisions.read", target, {
      ...place,
      ...(about ? { key: about.key } : {}),
    });
    if (asked !== latest.current) return;
    if (outcome.kind === "done") {
      setReading(decisionsReadingSchema.parse({ problem: null, ...(outcome.result as object) }));
      setRefreshError(null);
      return;
    }
    setRefreshError(
      outcome.kind === "failed" ? outcome.error : "The decisions were not read in time.",
    );
  };
  useEffect(() => {
    void read();
    return onDecisionsMoved(() => void read(), set);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- callers key this component by what it asks
  if (!reading)
    return refreshError ? (
      <OutcomeLine kind="error" text={refreshError} />
    ) : (
      <OutcomeLine kind="busy" text="Reading decisions…" />
    );
  return (
    <div className="flex flex-col gap-1">
      {about && (
        <Input
          aria-label={`Decision about ${about.label}`}
          placeholder="Decide something about this element"
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
      )}
      <Decisions
        reading={reading}
        at={{ ...place, target }}
        drafts={about && text.trim() ? [{ ...about, value: text.trim() }] : []}
        cellAnchorOf={cellAnchorOf}
        revisedSources={revisedSources}
        onReturnToCell={onReturnToCell}
        record={async (input) => {
          const error = await record(input);
          await read();
          if (!error) setText("");
          return error;
        }}
      />
      {refreshError && <OutcomeLine kind="error" text={refreshError} />}
    </div>
  );
}

export function linkedDecision(code: string): DecisionKey | null {
  const ref = decode(code);
  const link = ref.ok && ref.value.placement?.links[0];
  if (!link || ref.value.keyKind !== "UniqueId") return null;
  return decisionKey({
    product: "space",
    cell: "note",
    subject: linkedElement(uniqueIdSchema.parse(link), uniqueIdSchema.parse(ref.value.key)),
  });
}
