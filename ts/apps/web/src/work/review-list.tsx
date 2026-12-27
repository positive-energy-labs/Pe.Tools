import { useState } from "react";
import { diffCell } from "@pe/host-contracts/agent/cell-kind";
import { Button, ValueDiff } from "@pe/ui/write";
import { workCell } from "./cell-handle";
import { proposals, type CellWords, type Proposal } from "./cell-words";
import type { WorkDoor, WorkOutcome } from "./use-work";

const count = (n: number) => `${n} ${n === 1 ? "value" : "values"}`;

export function unreviewedNote(doc: unknown, where = ""): string | null {
  const waiting = proposals(doc).flat().length;
  return waiting ? `Nobody has reviewed ${count(waiting)} from Pea${where}.` : null;
}

export function ReviewList({
  work,
  words,
  current,
  readOnly,
  onOutcome,
}: {
  readonly work: WorkDoor;
  readonly words: CellWords;
  readonly current: (path: Proposal["path"]) => unknown;
  readonly readOnly?: string | null;
  readonly onOutcome: (outcome: WorkOutcome) => void;
}) {
  const [busy, setBusy] = useState(false);
  const { key } = work;
  const groups = proposals(work.doc);
  if (!key || !groups.length) return null;
  const verdicts = (items: readonly Proposal[], name: string, all = "") =>
    (["accept", "reject"] as const).map((review) => {
      const verb = review === "accept" ? "Accept" : "Reject";
      return (
        <Button
          key={review}
          kind={review === "accept" ? "framed" : "quiet"}
          label={`${verb} ${name}`}
          refusal={readOnly}
          busy={busy}
          onPress={async () => {
            setBusy(true);
            onOutcome(
              await work.edit(
                items.map(({ path }) => ({ target: workCell(key.route, path), review })),
                `${verb} ${name}`,
              ),
            );
            setBusy(false);
          }}
        >
          {verb + all}
        </Button>
      );
    });
  return (
    <section aria-label="Pea's values to review" className="grid gap-gutter p-gutter">
      {groups.map((items) => {
        const at = items[0]!.edit.at;
        return (
          <div key={items[0]!.edit.gesture ?? at} data-review-group className="grid gap-1">
            <div className="flex flex-wrap items-baseline gap-1">
              <span className="flex-1">
                <span data-tone="pea">Pea</span> proposes {count(items.length)}
                {at && <span className="text-ink-2"> · {new Date(at).toLocaleTimeString()}</span>}
              </span>
              {items.length > 1 && verdicts(items, `all ${count(items.length)}`, " all")}
            </div>
            <ul className="grid gap-1">
              {items.map(({ path, edit }) => {
                const kind = words.kind(path);
                const { prior } = edit;
                const before = prior ? (prior.delete ? null : prior.value) : current(path);
                const after = edit.delete ? undefined : edit.value;
                const changes =
                  edit.delete && before === undefined
                    ? [{ path: [] }]
                    : diffCell(kind, before, after);
                return (
                  <li
                    key={JSON.stringify(path)}
                    data-review-item
                    className="flex flex-wrap items-baseline gap-1"
                  >
                    <span className="grid flex-1">
                      <span className="font-strong">{words.label(path)}</span>
                      {changes.length === 0 && <span>Already {kind.display(after)}</span>}
                      {changes.map((change) => (
                        <span key={change.path.join()} data-review-change>
                          {change.path.length > 0 && `${change.path.join(" · ")}: `}
                          <ValueDiff
                            from={change.before ?? (before === undefined ? "not read" : "none")}
                            to={change.after ?? "removed"}
                          />
                        </span>
                      ))}
                      {edit.prior && (
                        <span className="text-ink-2">
                          {edit.prior.by === "pea"
                            ? "Replaces a value you accepted"
                            : "Replaces your draft"}
                        </span>
                      )}
                    </span>
                    {verdicts([{ path, edit }], words.label(path))}
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
    </section>
  );
}
