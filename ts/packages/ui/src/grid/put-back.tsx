import { useState } from "react";
import {
  putBackWords,
  RECEIPTS_STAY,
  type Written,
  type WrittenCell,
} from "@pe/host-contracts/put-back";
import type { ActionReceipt } from "@pe/host-contracts/agent";
import { Button, Empty, OutcomeLine, ValueDiff, type Outcome } from "../write/index.tsx";

export type Restore = Outcome | (() => Promise<Outcome>);
export function restored(
  rows: readonly Written<WrittenCell>[],
  result: unknown,
  targets: ActionReceipt["targets"],
): Outcome {
  const { value } = result as { value?: { values?: Parameters<typeof putBackWords>[1][] } };
  const text = rows
    .map(({ value: cell }, i) => {
      const answer = value?.values?.[i];
      const state = targets?.[i]?.state ?? "unknown";
      const note =
        state === "unknown" || !answer
          ? "Check Revit before trying again."
          : putBackWords(cell, answer);
      return `${cell.wrote.elementLabel} · ${cell.wrote.parameterName} · ${state} · ${note}`;
    })
    .join("\n");
  return {
    kind: rows.every((_, i) => targets?.[i]?.state === "committed") ? "ok" : "refused",
    text,
  };
}
type Selection<V extends WrittenCell> = readonly Written<V>[];
export function PutBackList<V extends WrittenCell>({
  rows,
  empty,
  plan,
  all,
  typeReach = "On the type: changes every placed instance of this type.",
}: {
  rows: Selection<V>;
  empty: string;
  typeReach?: string;
  plan: (rows: Selection<V>) => Promise<Restore>;
  all?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<{ apply: () => Promise<Outcome>; label: string }>();
  const [outcome, setOutcome] = useState<Outcome>();
  const run = async (selected: Selection<V>) => {
    setBusy(true);
    setConfirm(undefined);
    setOutcome(undefined);
    try {
      const out = await (confirm ? confirm.apply() : plan(selected));
      const label = selected
        .map(
          ({ value: { wrote: w } }) => `${w.elementLabel} · #${w.elementId} · ${w.parameterName}`,
        )
        .join(", ");
      if (typeof out === "function") setConfirm({ label, apply: out });
      else if (out.kind === "refused" && !confirm)
        setOutcome({ kind: "refused", text: `Not put back: ${label}`, detail: out.text });
      else setOutcome(out);
    } catch (error) {
      setOutcome({ kind: "error", text: String(error) });
    } finally {
      setBusy(false);
    }
  };
  if (!rows.length)
    return (
      <Empty story="scope" exit={RECEIPTS_STAY}>
        {empty}
      </Empty>
    );
  const eligible = rows.filter((row) => !row.stays);
  return (
    <div className="grid gap-gutter" data-panel="receipts">
      {outcome && <OutcomeLine {...outcome} />}
      <p>A value goes back only if nobody changed it since.</p>
      {outcome?.detail && <span data-tone="caution">{outcome.detail}</span>}
      {rows.map((row) => {
        const { wrote, was } = row.value;
        const name = `${wrote.elementLabel} · #${wrote.elementId}`;

        return (
          <div
            key={`${row.receipt}:${wrote.uniqueId}:${wrote.parameterId}`}
            data-receipt={row.receipt}
            data-put-back={wrote.uniqueId}
            className="grid gap-1"
          >
            <span className="font-strong">
              {name} · {wrote.parameterName}
            </span>
            {wrote.scope === "type" && <span data-tone="caution">{typeReach}</span>}
            <span>
              <ValueDiff
                from={wrote.displayValue ?? wrote.rawValue}
                to={was.displayValue ?? was.rawValue}
              />
              <span className="text-ink-2"> · written {new Date(row.at).toLocaleString()}</span>
            </span>
            {!confirm && (
              <span>
                <Button
                  label={`Put back ${name} ${wrote.parameterName}`}
                  data-action="put-back"
                  busy={busy}
                  refusal={row.stays}
                  onPress={() => void run([row])}
                >
                  Put back
                </Button>
              </span>
            )}
          </div>
        );
      })}
      {!confirm && all && eligible.length > 1 && (
        <Button
          label="Put back all"
          data-action="put-back-all"
          busy={busy}
          onPress={() => void run(eligible)}
        />
      )}
      {confirm && (
        <>
          <Button label="Cancel" kind="quiet" onPress={() => setConfirm(undefined)} />
          <Button
            kind="commit"
            label="Confirm put-back"
            data-action="confirm-put-back"
            onPress={() => void run([])}
          >
            Confirm put-back of {confirm.label}
          </Button>
        </>
      )}
    </div>
  );
}
