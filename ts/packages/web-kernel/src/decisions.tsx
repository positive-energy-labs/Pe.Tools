import { useState, type ReactNode } from "react";
import type { z } from "zod";
import {
  citationUrl,
  decisionKeyCode,
  type Author,
  type Citation,
  type CitedIn,
  type Decision,
  type decisionsCommands,
  type DecisionKey,
  type DecisionsReading,
  type RecordedStanding,
} from "@pe/host-contracts/agent";
import { Button, Empty, Input, OutcomeLine } from "@pe/ui/write";

export type RecordInput = z.output<(typeof decisionsCommands)["decisions.record"]["input"]>;
type RecordedValue = Extract<RecordInput["decision"], { kind: "value" }>;
export interface DecisionDraftRow extends Pick<RecordedValue, "basis" | "fingerprints"> {
  readonly key: DecisionKey;
  readonly label: string;
  readonly value: string | null;
  readonly by?: Author;
}
type Row = Pick<DecisionDraftRow, "key" | "label"> & {
  readonly standing?: RecordedStanding;
  readonly draft?: DecisionDraftRow;
};

const when = (at: string) => new Date(at).toLocaleString();
const valueOf = (decision: Decision) =>
  decision.kind === "withdrawal"
    ? "withdrawn"
    : [
        typeof decision.value === "string" ? decision.value : JSON.stringify(decision.value),
        decision.unit,
      ]
        .filter(Boolean)
        .join(" ");
const again = ({ key, why, ...decision }: Decision, label: string, said: string) => {
  const common = { key, label, why: said || why };
  if (decision.kind === "withdrawal") return { ...common, kind: decision.kind };
  const { value, unit, basis, fingerprints, citations } = decision;
  return { ...common, kind: decision.kind, value, unit, basis, fingerprints, citations };
};

export function Citations({ of, at }: { of: readonly Citation[] | undefined; at: CitedIn }) {
  return of?.map((citation, index) => (
    <span key={index} className="text-ink-2">
      from{" "}
      <a href={citationUrl(citation, at)} target="_blank" rel="noopener" className="underline">
        {citation.label ?? "a document"}
        {citation.page && `, page ${citation.page}`}
      </a>
      {citation.supports && ` for ${citation.supports}`}
    </span>
  ));
}

function DecisionRow({
  row: { key, label, standing, draft },
  at,
  refusal,
  review,
  record,
}: {
  row: Row;
  at: CitedIn;
  refusal: string | null;
  review: ((standing: RecordedStanding) => ReactNode) | undefined;
  record: (input: RecordInput) => Promise<string | null>;
}) {
  const [why, setWhy] = useState("");
  const [state, setState] = useState<{ busy?: true; error?: string | null }>({});
  const send = async (decision: RecordInput["decision"], by?: Author) => {
    setState({ busy: true });
    const error = await record({
      decision,
      saw: standing?.replaces ?? [],
      ...(by === "pea" ? { proposedBy: { kind: "pea" as const } } : {}),
    });
    setState({ error });
    if (!error) setWhy("");
  };
  const act = (verb: string, decision: () => RecordInput["decision"], by?: Author) => (
    <Button
      label={verb}
      refusal={refusal}
      busy={state.busy}
      onPress={() => void send(decision(), by)}
    />
  );
  const canWithdraw = !draft && standing?.inEffect && !standing.contested;
  const withdraw = () => ({ kind: "withdrawal" as const, key, label, why });
  return (
    <li className="flex flex-col gap-1 border-b border-line py-1" data-decision={label}>
      <p>
        {label}
        {standing?.contested && <span data-tone="caution"> · people disagree, newest is used</span>}
      </p>
      {standing?.open.map(({ sha256, decision }) => (
        <div key={sha256} className="flex flex-wrap items-center gap-1">
          <span>
            {valueOf(decision)}{" "}
            <span className="text-ink-2">
              {decision.recordedBy}
              {decision.proposedBy.kind === "pea" && " · proposed by Pea"} ·{" "}
              {when(decision.recordedAt)}
              {decision.why && ` · ${decision.why}`}
            </span>
          </span>
          {decision.kind === "value" && <Citations of={decision.citations} at={at} />}
          {standing.contested &&
            act(
              decision.kind === "withdrawal" ? "Keep withdrawn" : `Keep ${valueOf(decision)}`,
              () => again(decision, label, why),
            )}
        </div>
      ))}
      {standing && review?.(standing)}
      {draft && (
        <p>
          <span className="font-strong">{draft.value ?? "withdraw"}</span>{" "}
          <span className="text-ink-2">not recorded, only on this computer</span>
        </p>
      )}
      <div className="flex flex-wrap items-center gap-1">
        {(draft || canWithdraw || standing?.contested) && (
          <Input
            aria-label={`Why, for ${label}`}
            placeholder="Why"
            value={why}
            onChange={(event) => setWhy(event.target.value)}
          />
        )}
        {draft &&
          (draft.value === null
            ? act("Record withdrawal", withdraw, draft.by)
            : act(
                `Record ${draft.value}`,
                () => {
                  const { value, basis, fingerprints } = draft;
                  return { kind: "value", key, label, value, why, basis, fingerprints };
                },
                draft.by,
              ))}
        {canWithdraw && act("Withdraw", withdraw)}
      </div>
      {state.error && <OutcomeLine kind="error" text="Not recorded." detail={state.error} />}
    </li>
  );
}

export function Decisions({
  reading: { problem, decisions, heard, unusable },
  at,
  drafts = [],
  labelOf,
  review,
  record,
}: {
  reading: DecisionsReading;
  at: CitedIn;
  drafts?: readonly DecisionDraftRow[];
  labelOf?: (key: DecisionKey) => string | null | undefined;
  review?: (standing: RecordedStanding) => ReactNode;
  record: (input: RecordInput) => Promise<string | null>;
}) {
  const rows = new Map<string, Row>(
    decisions.flatMap((standing) =>
      standing.open[0]
        ? [
            [
              decisionKeyCode(standing.key),
              {
                key: standing.key,
                label: labelOf?.(standing.key) || standing.open[0].decision.label,
                standing,
              },
            ] as const,
          ]
        : [],
    ),
  );
  for (const draft of drafts) {
    const code = decisionKeyCode(draft.key);
    const existing = rows.get(code);
    rows.set(code, {
      ...draft,
      ...existing,
      label: existing?.label || labelOf?.(draft.key) || draft.label,
      draft,
    });
  }
  return (
    <section aria-label="Team decisions" className="flex flex-col gap-1">
      {problem && (
        <p role="status" data-tone="caution" data-decisions-problem={problem.code}>
          {problem.message}
        </p>
      )}
      {unusable > 0 && (
        <p role="status" data-tone="caution">
          {unusable} {unusable === 1 ? "file" : "files"} cannot be read yet, so a coworker’s
          decision may still be arriving.
        </p>
      )}
      {!problem && !rows.size && (
        <Empty story="scope" exit="Record a decision">
          Nothing recorded here yet
        </Empty>
      )}
      <ul>
        {[...rows]
          .sort(([, a], [, b]) => a.label.localeCompare(b.label))
          .map(([code, row]) => (
            <DecisionRow
              key={code}
              row={row}
              at={at}
              refusal={problem?.message ?? null}
              review={review}
              record={record}
            />
          ))}
      </ul>
      {heard.length > 0 && (
        <p className="text-ink-2">
          Last heard from{" "}
          {heard
            .map(({ person, lastRecordedAt }) => `${person} ${when(lastRecordedAt)}`)
            .join(", ")}
        </p>
      )}
    </section>
  );
}
