import type { RulingReview } from "@pe/ducts-contract/duct-systems/ducts-read";
import { AXES, keepRuling, rebindRuling } from "@pe/ducts-domain/ruling-review";
import type { RecordedStanding, DecisionKey } from "@pe/host-contracts/agent";
import type { RecordInput } from "@pe/web-kernel/decisions";
import { Button, OutcomeLine } from "@pe/ui/write";
import { useState } from "react";

type Changes = Extract<RulingReview["check"], { state: "changed" }>["changes"];
const said = ({ value, unit }: Changes[number]["current"]) =>
  [typeof value === "number" ? Math.round(value * 100) / 100 : (value ?? "none"), unit]
    .filter((word) => word !== undefined)
    .join(" ");

function changeWords(changes: Changes) {
  return [...Map.groupBy(changes, ({ label }) => label)]
    .map(([label, of]) => {
      const steps = of.filter(({ field }) => AXES.includes(field));
      const feet = Math.hypot(
        ...steps.map(({ recorded, current }) => Number(current.value) - Number(recorded.value)),
      );
      return `${label}: ${[
        ...(steps.length ? [`the end moved ${said({ value: feet, unit: "ft" })}`] : []),
        ...of
          .filter((change) => !steps.includes(change))
          .map(
            ({ field, recorded, current }) =>
              `${field.toLowerCase()} ${said(recorded)} → ${said(current)}`,
          ),
      ].join(", ")}`;
    })
    .join("; ");
}

export function rebindTargetLabel(
  { key: was }: Pick<RecordedStanding, "key">,
  { key, to }: Pick<NonNullable<RulingReview["rebind"]>, "key" | "to">,
  labelOf: (key: DecisionKey) => string,
) {
  const prefix = `${key.ruling?.replace(/[-.]/g, " ") ?? "role"} at `;
  const stayed =
    key.pair && [key.subject, key.pair].find((end) => end === was.subject || end === was.pair);
  const kept = stayed ? labelOf({ ...key, subject: stayed, pair: undefined }) : "";
  const keptName =
    kept.startsWith(prefix) && !kept.endsWith("an element outside this read")
      ? kept.slice(prefix.length)
      : "";
  if (!keptName) return `${prefix}${to}`;
  return `${prefix}${key.subject === stayed ? `${keptName} and ${to}` : `${to} and ${keptName}`}`;
}

export function RulingReviewLine({
  standing,
  review: { check, now, rebind },
  labelOf,
  refusal,
  record,
}: {
  standing: RecordedStanding;
  review: RulingReview;
  labelOf: (key: DecisionKey) => string;
  refusal: string | null;
  record: (input: RecordInput) => Promise<string | null>;
}) {
  const [state, setState] = useState<{ busy?: true; error?: string | null }>({});
  if (check.state === "unchanged") return null;
  const label = labelOf(standing.key);
  const act = (verb: string, send: () => Promise<string | null>) => (
    <Button
      label={verb}
      refusal={refusal}
      busy={state.busy}
      onPress={async () => {
        setState({ busy: true });
        setState({ error: await send() });
      }}
    />
  );
  return (
    <div className="flex flex-col gap-1" data-review={check.state}>
      {check.state === "changed" ? (
        <p data-tone="caution">
          Needs review: {changeWords(check.changes)}.{" "}
          {rebind?.held
            ? `The same ruling is already on ${rebind.to}.`
            : rebind
              ? `${rebind.to} now has the end this was decided about. The ruling was not moved.`
              : "The ruling was not changed."}
        </p>
      ) : (
        <p className="text-ink-2">Can't check: {check.reason}.</p>
      )}
      <div className="flex flex-wrap gap-1">
        {rebind &&
          act(rebind.held ? "Withdraw from here" : `Move to ${rebind.to}`, () => {
            const to = rebindTargetLabel(standing, rebind, labelOf);
            return rebindRuling(standing, { from: label, to }, rebind, record);
          })}
        {now &&
          !standing.contested &&
          act("Keep here", () => keepRuling(standing, label, now, record))}
      </div>
      {state.error && <OutcomeLine kind="error" text="Not finished." detail={state.error} />}
    </div>
  );
}
