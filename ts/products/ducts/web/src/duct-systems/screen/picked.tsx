import type { InboxItem, StageIssue } from "@pe/ducts-domain/duct-systems/inbox-rows";
import type { Members, SubjectKey } from "@pe/web-kernel/attention";
import type { ElementIndex } from "@pe/web-kernel/element-index";
import type { Ruling } from "../../annotations.tsx";
import { focusedElement, issueOf } from "../../cell-focus.ts";
import { RulingBody } from "./rulings.tsx";
import { Prose } from "./words.tsx";

type Picked =
  | { kind: "element"; id: number }
  | { kind: "subject"; key: SubjectKey; row: InboxItem | null; members: readonly number[] };

export function pickedOf(
  key: SubjectKey,
  elements: ElementIndex,
  membership: Members,
  rows: ReadonlyMap<string, InboxItem>,
): Picked {
  const id = focusedElement(key, elements);
  if (id != null && id > 0) return { kind: "element", id };
  const members = (membership.get(key) ?? [])
    .map((member) => elements.idOf(member))
    .filter((n) => Number.isFinite(n) && n > 0);
  return { kind: "subject", key, row: rows.get(issueOf(key)) ?? null, members };
}

export function rulingIssue(r: Ruling, issues: readonly StageIssue[]) {
  const finding = r.kind === "issue" ? r.issue.id : r.finding.id;
  return issues.find((issue) => issue.findings.includes(finding))?.key ?? finding;
}

export const pickedName = (at: Picked, nameOf: (id: number) => string) =>
  at.kind === "element" ? nameOf(at.id) : (at.row?.title ?? `${at.members.length} elements`);

export function SubjectFacts({
  at: { key, row, members },
  ruled,
}: {
  at: Extract<Picked, { kind: "subject" }>;
  ruled: Ruling | null;
}) {
  return (
    <div
      className="flex flex-col gap-1"
      data-picture-subject={key}
      data-picture-members={members.join(",")}
    >
      {row ? <p data-inbox-status="">{row.status}</p> : null}
      {ruled ? <RulingBody r={ruled} /> : null}
      {members.length ? (
        <p>
          <Prose
            text={row ? (row.parts ?? [row.note ?? row.title]) : `${members.length} elements`}
            revit={members}
          />
        </p>
      ) : (
        <p className="text-ink-2">Nothing in the opened systems</p>
      )}
    </div>
  );
}
