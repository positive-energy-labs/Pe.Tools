import { useState } from "react";
import type { CellTarget, CellWrite, SettingTier, WorkKey } from "@pe/host-contracts/agent";
import { diffCell } from "@pe/host-contracts/agent/cell-kind";
import { Button, ValueDiff } from "../write/index.tsx";
import { HOME_SETTINGS_FILE } from "@pe/host-contracts/agent/route-state";
import { PARAMETER_VALUES_ROUTE } from "@pe/host-contracts/agent/canonical-target";
import { cellEditVersion } from "@pe/host-contracts/agent/draft";
import { proposals, type CellWords, type Proposal } from "./cell-words.ts";
import type { EditWork, WorkOutcome } from "./staging.ts";
export const workCell = (
  product: string,
  path: readonly [string, ...string[]],
): Extract<CellTarget, { at: "cell" }> =>
  path.length === 1 || path.at(-1) === ""
    ? { at: "cell", product, cell: path.join(".") }
    : { at: "cell", product, cell: path.slice(0, -1).join("."), subject: path.at(-1)! };

const count = (n: number) => `${n} ${n === 1 ? "value" : "values"}`;

function settingTargetOf(key: WorkKey, path: Proposal["path"]): CellTarget | null {
  if (key.binding !== "file" || key.route !== "settings") return null;
  if (path[0] !== "fields" || path.length < 2) return null;
  const owner = HOME_SETTINGS_FILE.exec(key.file.path)?.[1];
  if (!owner) return null;
  const tier: SettingTier | null =
    key.file.home === "user" || key.file.home === "firm"
      ? key.file.home
      : key.file.home.startsWith("project:")
        ? "project"
        : null;
  if (!tier) return null;
  const pointer = path[1]!;
  const segments = pointer
    .replace(/^\//, "")
    .split("/")
    .filter(Boolean)
    .map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
  if (!segments.length) return null;
  return { at: "setting", tier, owner, path: segments };
}

export function reviewTarget(key: WorkKey, item: Proposal): CellTarget {
  if (key.route === PARAMETER_VALUES_ROUTE && item.target) {
    return { at: "parameter", canonical: item.target };
  }
  return settingTargetOf(key, item.path) ?? workCell(key.route, item.path);
}

export function reviewWrites(
  key: WorkKey,
  items: readonly Proposal[],
  review: "accept" | "reject",
): CellWrite[] {
  return items.map((item) => ({
    target: reviewTarget(key, item),
    review,
    expectedVersion: cellEditVersion(item.suggestion),
  }));
}

export function unreviewedNote(doc: unknown, where = ""): string | null {
  const waiting = proposals(doc).flat().length;
  return waiting ? `Nobody has reviewed ${count(waiting)} from Pea${where}.` : null;
}

export function ReviewList({
  work,
  words,
  current,
  scope,
  readOnly,
  onOutcome,
}: {
  readonly work: EditWork;
  readonly words: CellWords;
  readonly scope?: unknown;
  readonly current: (path: Proposal["path"]) => unknown;
  readonly readOnly?: string | null;
  readonly onOutcome: (outcome: WorkOutcome) => void;
}) {
  const [busy, setBusy] = useState(false);
  const { key } = work;
  const groups = proposals(scope ?? work.doc);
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
            onOutcome(await work.edit(reviewWrites(key, items, review), `${verb} ${name}`));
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
        const at = items[0]!.suggestion.at;
        return (
          <div key={items[0]!.suggestion.gesture ?? at} data-review-group className="grid gap-1">
            <div className="flex flex-wrap items-baseline gap-1">
              <span className="flex-1">
                <span data-tone="pea">Pea</span> proposes {count(items.length)}
                {at && <span className="text-ink-2"> · {new Date(at).toLocaleTimeString()}</span>}
              </span>
              {items.length > 1 && verdicts(items, `all ${count(items.length)}`, " all")}
            </div>
            <ul className="grid gap-1">
              {items.map((item) => {
                const { path, edit, suggestion, parameterName } = item;
                const kind = words.kind(path);
                const label = words.label(path, parameterName ? [parameterName] : []);
                const before = edit ? (edit.delete ? null : edit.value) : current(path);
                const after = suggestion.delete ? undefined : suggestion.value;
                const changes =
                  suggestion.delete && before === undefined
                    ? [{ path: [] }]
                    : diffCell(kind, before, after);
                return (
                  <li
                    key={JSON.stringify(path)}
                    data-review-item
                    className="flex flex-wrap items-baseline gap-1"
                  >
                    <span className="grid flex-1">
                      <span className="font-strong">{label}</span>
                      {changes.length === 0 && <span>Already {kind.display(after)}</span>}
                      {changes.map((change) => (
                        <span key={change.path.join()} data-review-change>
                          {change.path.length > 0 && `${change.path.join(" · ")}: `}
                          <ValueDiff
                            from={change.before ?? (before === undefined ? "not read" : "none")}
                            to={change.after ?? (suggestion.delete ? "cleared" : "removed")}
                          />
                        </span>
                      ))}
                      {edit && (
                        <span className="text-ink-2">
                          {edit.acceptedBy
                            ? "Replaces a value you accepted"
                            : "Replaces your draft"}
                        </span>
                      )}
                    </span>
                    {verdicts([item], label)}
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
