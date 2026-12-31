import {
  isRecord,
  sameReceiptWork,
  type ActionReceipt,
  type StepRef,
  type WorkEdit,
  type WorkKey,
  type WorkTimeline,
} from "@pe/host-contracts/agent";
import { workAuthor } from "../identity.ts";
import { canonicalJson, overlaps, sameJson, setAt, valueAt } from "./json.ts";
import { sha256Hex } from "../sha256.ts";

export const RETAINED_EDITS = 256;

type Row = WorkTimeline["rows"][number];
type EditRow = Extract<Row, { kind: "edit" | "restore" }>;
type Work = { key: WorkKey; revision: number; doc: unknown; edits: readonly WorkEdit[] };
interface TimelineCandidate {
  ref: StepRef;
  at: number;
  refusal: string | null;
  written?: string;
  gesture?: string;
  plan?: { key: WorkKey; head: number; revisions: number[] }[];
}
export interface TimelinePart {
  rows: readonly Row[];
  undo: TimelineCandidate | null;
  redo: TimelineCandidate | null;
}

export function restored(doc: unknown, edit: WorkEdit): unknown {
  for (const { path, before, after, created } of edit.record.changes) {
    if (!sameJson(valueAt(doc, path), after)) return undefined;
    for (let i = 1; i < path.length; i++) {
      const parent = valueAt(doc, path.slice(0, i));
      if (parent !== undefined && !isRecord(parent)) return undefined;
    }
    const underWaitingCell =
      before === undefined &&
      !path.includes("edit") &&
      !path.includes("suggestion") &&
      path.some((_, i) => {
        if (i === 0) return false;
        const ancestor = valueAt(doc, path.slice(0, i));
        return isRecord(ancestor) && ancestor.suggestion !== undefined;
      });
    if (underWaitingCell) continue;
    doc = setAt(doc, path, before);
    if (created)
      for (let i = path.length - 1; i >= created; i--) {
        const prefix = path.slice(0, i);
        const parent = valueAt(doc, prefix);
        if (!isRecord(parent) || Object.keys(parent).length) break;
        doc = setAt(doc, prefix, undefined);
      }
  }
  return doc;
}

type Group = {
  author: string | null;
  press: string | undefined;
  label: string;
  at: number;
  members: WorkEdit[];
  applied: number;
  gap: boolean;
  first: number;
};

function fold(key: WorkKey, edits: readonly WorkEdit[], rows: Row[]) {
  const stack = { undo: [] as Group[], redo: [] as Group[] };
  const groups = new Map<number, Group>();
  const displayed = new Map<Group, EditRow[]>();
  let prior: WorkEdit | undefined;
  for (const [indexInHistory, edit] of edits.entries()) {
    const r = edit.record;
    if (prior && prior.revision !== edit.base) for (const g of displayed.keys()) g.gap = true;
    const previous = prior;
    prior = edit;
    if (r.kind === "publish" || r.kind === "retire") continue;
    const row: EditRow = {
      kind: r.kind === "apply" ? "edit" : "restore",
      work: key,
      revision: edit.revision,
      by: edit.author ? (workAuthor(r.actor)?.by ?? "unknown") : "unknown",
      label:
        r.label ??
        (r.changes[0]?.path.length ? "Edit " + r.changes[0].path.join(".") : "Edit Work"),
      state: r.undone ? "undone" : "applied",
      at: r.at,
    };
    rows.push(row);
    if (r.kind === "apply") {
      if (!r.changes.length) continue;
      const last =
        previous?.record.kind === "apply" &&
        previous.revision === edit.base &&
        r.press &&
        r.press === previous.record.press &&
        previous.author === edit.author
          ? groups.get(previous.revision)
          : undefined;
      const group: Group = last ?? {
        author: edit.author,
        press: r.press ?? undefined,
        label: r.label || "Edit Work",
        at: r.at,
        members: [],
        applied: 0,
        gap: !!r.continues,
        first: indexInHistory,
      };
      if (!last) displayed.set(group, []);
      if (edit.author !== null) {
        if (!last) stack.undo.push(group);
        stack.redo = stack.redo.filter((g) => g.author !== edit.author);
        groups.set(edit.revision, group);
      }
      group.members.push(edit);
      group.applied++;
      group.at = r.at;
      if (!r.label && group.label !== "Edit Work") row.label = group.label;
      displayed.get(group)!.push(row);
      continue;
    }
    const group = groups.get(r.restores!);
    if (!group || group.author !== edit.author) continue;
    const undo = group.members[group.applied - 1]?.revision === r.restores;
    const index = undo ? group.applied - 1 : group.applied;
    if (group.members[index]?.revision !== r.restores) {
      group.gap = true;
      continue;
    }
    group.members[index] = edit;
    groups.set(edit.revision, group);
    group.applied += undo ? -1 : 1;
    group.at = r.at;
    if (!group.applied || group.applied === group.members.length) {
      const source = undo ? stack.undo : stack.redo;
      const pos = source.indexOf(group);
      if (pos !== -1) source.splice(pos, 1);
      (undo ? stack.redo : stack.undo).push(group);
    }
  }

  return { stack, displayed };
}

const workName = (key: WorkKey) =>
  key.binding === "document"
    ? key.route
    : `${key.file.home.replace(/^project:.*/, "project")} ${key.file.path}`;

function pick(candidates: readonly TimelineCandidate[]): TimelineCandidate | null {
  const steps = new Map<unknown, TimelineCandidate[]>();
  for (const candidate of candidates) {
    const id = (candidate.plan && candidate.gesture) || candidate;
    steps.set(id, [...(steps.get(id) ?? []), candidate]);
  }
  const offered = [...steps.values()].map((members): TimelineCandidate => {
    const drafts = members.filter((m) => !m.written);
    const taken = drafts.length ? drafts : members;
    const left = drafts.length ? members.flatMap((m) => m.written ?? []) : [];
    const first = taken[0]!;
    const { label } = first.ref;
    return members.length === 1
      ? first
      : {
          ...first,
          at: Math.max(...taken.map((m) => m.at)),
          ref: {
            step: sha256Hex(canonicalJson(taken.map((m) => m.ref))),
            label: left.length ? `${label} (leaves ${left.join(", ")}, already written)` : label,
          },
          refusal: taken.find((m) => m.refusal)?.refusal ?? null,
          plan: taken.flatMap((m) => m.plan ?? []),
        };
  });
  offered.sort((a, b) => b.at - a.at);
  const open = offered.find((step) => !step.written);
  return (open && !open.refusal ? open : offered[0]) ?? null;
}

const rowTime = (row: Row) => (typeof row.at === "number" ? row.at : Date.parse(row.at) || 0);

export function projectWorks(
  works: readonly Work[],
  receipts: readonly ActionReceipt[],
  author: string | null,
  home?: TimelinePart,
): TimelinePart {
  const rows: Row[] = [];
  const offers = { undo: [] as TimelineCandidate[], redo: [] as TimelineCandidate[] };
  const shown = new Set<string>();
  for (const { key, edits, doc, revision } of works) {
    const { stack, displayed } = fold(key, edits, rows);
    const consumed = receipts.flatMap((receipt) =>
      receipt.consumes.flatMap((item) => {
        if (item.kind !== "work" || !sameReceiptWork(item.probe.handle.key, key)) return [];
        if (!shown.has(receipt.id)) {
          shown.add(receipt.id);
          rows.push({
            kind: "receipt",
            work: key,
            id: receipt.id,
            label: receipt.key,
            by: workAuthor(receipt.caller)?.by ?? "unknown",
            state:
              receipt.state === "running" && receipt.cancellationRequested
                ? "stopping"
                : receipt.state,
            at: Date.parse(receipt.startedAt) || 0,
          });
        }
        const retired =
          (receipt.state === "succeeded" || receipt.state === "incomplete") &&
          Array.isArray(receipt.retirements)
            ? receipt.retirements.flatMap((r) => (sameReceiptWork(r.work, key) ? r.paths : []))
            : [];
        const unsettled = ["running", "unknown"].includes(receipt.state);
        const writing = (unsettled && receipt.boundRetirement?.cells) || [];
        const paths =
          (receipt.state === "incomplete" || receipt.state === "succeeded") &&
          Array.isArray(receipt.retirements)
            ? retired
            : [
                ...item.probe.paths,
                ...writing.flatMap((cell) => (sameReceiptWork(cell.work, key) ? [cell.path] : [])),
              ];
        return [{ receipt, item, retired, unsettled, paths }];
      }),
    );
    const undoable = new Set(stack.undo.filter((g) => g.author === author).reverse());
    const redoable = stack.redo.findLast((g) => g.author === author);
    let reached = true;
    for (const group of new Set([...undoable, ...displayed.keys()])) {
      const { members, label, at } = group;
      const direction =
        reached && undoable.has(group) ? "undo" : group === redoable ? "redo" : null;
      const pending =
        direction === "redo"
          ? members.slice(group.applied)
          : members.slice(0, group.applied).reverse();
      let reason =
        group.gap ||
        edits.at(-1)?.revision !== revision ||
        members.some((e) => e.record.undone) ||
        edits.length + pending.length - 1 - group.first > RETAINED_EDITS
          ? "The retained history is incomplete"
          : null;
      const barriers = members.flatMap((e) => e.record.consumedBy ?? []);
      let editedLater = false;
      let notWritten: EditRow["notWritten"];
      let landed = false;
      for (const { receipt, item, unsettled, paths } of consumed) {
        const covered = members.filter((e) => e.revision <= item.probe.handle.revision);
        const matching = covered
          .flatMap((e) => e.record.changes)
          .filter((c) => paths.some((p) => overlaps(c.path, p)));
        if (!matching.length) continue;
        if (
          unsettled ||
          receipt.state === "incomplete" ||
          (receipt.state === "succeeded" && receipt.effects.length)
        )
          barriers.push(receipt.id);
        if (
          landed ||
          covered.length !== members.length ||
          !matching.some(
            (c) =>
              sameJson(valueAt(item.expected, c.path), c.after) &&
              sameJson(valueAt(doc, c.path), c.after),
          )
        )
          continue;
        if (receipt.state === "succeeded" && receipt.effects.length) {
          landed = true;
          notWritten = undefined;
        }
        if (receipt.state === "cancelled" && receipt.error.includes("rejected by"))
          notWritten = {
            invocation: receipt.id,
            reason: receipt.error,
            rejected: group.author === workAuthor(receipt.caller)?.key,
          };
      }
      for (const later of edits) {
        if (
          members.some(
            (m) =>
              m.revision < later.revision &&
              m.record.changes.some((c) =>
                later.record.changes.some((p) => overlaps(p.path, c.path)),
              ),
          )
        ) {
          if (later.record.kind === "apply" || later.record.kind === "restore")
            editedLater ||= !members.includes(later);
          else if (later.record.receipt) barriers.push(later.record.receipt);
          else reason ??= `${label} was changed elsewhere at r${later.revision}`;
        }
      }
      const barrier = barriers[0];
      const written =
        direction === "undo" &&
        !!barrier &&
        !reason &&
        !editedLater &&
        barriers.every((id) =>
          consumed.some(
            ({ receipt, item, retired }) =>
              receipt.id === id &&
              (receipt.state === "succeeded" ||
                (receipt.state === "incomplete" &&
                  retired.some((path) => item.probe.paths.some((p) => overlaps(path, p))))),
          ),
        ) &&
        pending.every((e) =>
          e.record.changes.every((c) =>
            consumed.some(
              ({ item, retired }) =>
                retired.length &&
                e.revision <= item.probe.handle.revision &&
                sameJson(valueAt(item.expected, c.path), c.after) &&
                (c.path.at(-1) !== "edit" || retired.some((path) => overlaps(path, c.path))),
            ),
          ),
        );
      if (direction === "undo" && !written) reached = false;
      if (direction && !barrier && !reason) {
        let projected = doc;
        for (const member of pending) {
          projected = restored(projected, member);
          if (projected == null) {
            reason = `${label} was changed elsewhere at r${revision}`;
            break;
          }
        }
      }
      const blockedBy = barrier
        ? { receipt: barrier, label: receipts.find((r) => r.id === barrier)?.key ?? barrier }
        : reason
          ? { reason }
          : undefined;
      for (const entry of displayed.get(group)!) {
        entry.state = !group.applied
          ? "undone"
          : barrier
            ? "blocked"
            : reason
              ? "superseded"
              : "applied";
        if (blockedBy) entry.blockedBy = blockedBy;
        if (notWritten) entry.notWritten = notWritten;
      }
      if (!author || !direction || !pending.length) continue;
      const revisions = pending.map((e) => e.revision);
      offers[direction].push({
        at,
        ...(written && { written: workName(key) }),
        ref: { step: sha256Hex(canonicalJson([key, author, direction, revisions])), label },
        gesture: group.press,
        plan: [{ key, head: revision, revisions }],
        refusal: barrier
          ? `Cannot ${direction} "${label}": a write (${barrier}) already consumed it`
          : reason,
      });
    }
  }
  if (home) {
    rows.push(...home.rows);
    if (home.undo) offers.undo.push(home.undo);
    if (home.redo) offers.redo.push(home.redo);
  }
  rows.sort((a, b) => rowTime(a) - rowTime(b));
  return { rows, undo: pick(offers.undo), redo: pick(offers.redo) };
}
