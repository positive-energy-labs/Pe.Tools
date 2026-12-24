import { useCallback, useEffect, useState } from "react";
import {
  decisionKey,
  decisionsReadingSchema,
  linkedElement,
  uniqueIdSchema,
  type DecisionKey,
  type DecisionsReading,
  type ExecutionTarget,
} from "@pe/host-contracts/agent";
import { decode } from "@pe/host-contracts/agent/subject-ref";
import { handle } from "@pe/host-contracts/agent/handle";
import { Decisions, type RecordInput } from "@pe/web-kernel/decisions";
import { Input, OutcomeLine } from "@pe/ui/write";
import { useCommand } from "./use-command";

export function useRecordDecision(target: ExecutionTarget | null, place: object = {}) {
  const { run } = useCommand();
  return async (input: RecordInput) => {
    if (!target) return "Choose a model first.";
    const outcome = await run(handle("decisions.record"), target, { ...place, ...input });
    return outcome.kind === "done"
      ? null
      : outcome.kind === "failed"
        ? outcome.error
        : "This window stopped waiting. Read the decisions again before recording.";
  };
}

export function RecordedDecisions({
  target,
  folder,
  set,
  about,
}: {
  target: ExecutionTarget;
  folder?: string;
  set?: string;
  about?: { readonly key: DecisionKey; readonly label: string };
}) {
  const { run } = useCommand();
  const [reading, setReading] = useState<DecisionsReading | string>();
  const [text, setText] = useState("");
  const place = folder ? { folder, set } : {};
  const record = useRecordDecision(target, place);
  const asked = JSON.stringify([target, place, about?.key]);
  const read = useCallback(async () => {
    const outcome = await run(handle("decisions.read"), target, {
      ...place,
      ...(about ? { key: about.key } : {}),
    });
    setReading(
      outcome.kind === "done"
        ? decisionsReadingSchema.parse({ problem: null, ...(outcome.result as object) })
        : outcome.kind === "failed"
          ? outcome.error
          : "The decisions were not read in time.",
    );
  }, [asked, run]); // eslint-disable-line react-hooks/exhaustive-deps -- `asked` is every input by value
  useEffect(() => {
    setText("");
    setReading(undefined);
    void read();
  }, [read]);
  if (reading === undefined) return <OutcomeLine kind="busy" text="Reading decisions…" />;
  if (typeof reading === "string") return <OutcomeLine kind="error" text={reading} />;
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
        drafts={about && text.trim() ? [{ ...about, value: text.trim() }] : []}
        record={async (input) => {
          const error = await record(input);
          await read();
          if (!error) setText("");
          return error;
        }}
      />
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
