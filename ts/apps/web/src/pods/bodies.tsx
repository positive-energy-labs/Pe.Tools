import { useMemo, useState } from "react";
import { z } from "zod";
import {
  FAMILY_MODEL_SCHEMA,
  FAMILY_PATCH_SCHEMA,
  SCHEDULE_BATCH_SCHEMA,
  SCHEDULE_PROFILE_SCHEMA,
  type PodMember,
  type RoutePage,
  type podsRouteState,
} from "@pe/host-contracts/agent";
import { type podsRosterValue, type podsValue } from "@pe/host-contracts/agent/reads/pods";
import { handle } from "@pe/host-contracts/agent/handle";
import { List, useCollection } from "@pe/ui/list";
import { Button, Cell, Empty } from "@pe/ui/write";
import { podDiagnostic } from "#/route/readable-refusal";
import { cellProps } from "#/work/cell-handle";
import { FileEditor, basisDoor } from "#/work/file-editor";
import { useCommand } from "#/work/use-command";
import type { WorkSurface } from "#/work/work-route";
import { PodActionsPanel } from "./actions-panel";
import { memberSheet } from "./fields";
import { RunDetail, runRow } from "./run-row";

import { decode, subjectCode, type SubjectRefCode } from "@pe/host-contracts/agent/subject-ref";
import { podMemberSchema } from "@pe/host-contracts/agent";
type Closer = AuthorData["unresolved"][number];
/** A Pod member as a subject: keyKind `name`, the tuple `[pod, path]` (ADR 0035 rule 2). */
const podMemberCode = (member: PodMember): SubjectRefCode =>
  subjectCode({ keyKind: "name", key: [member.pod, member.path] });
/** The member a subject code names, or null for any other subject. */
export const podMemberOfCode = (code: string | undefined): PodMember | null => {
  const ref = code === undefined ? null : decode(code);
  if (!ref?.ok || ref.value.keyKind !== "name" || ref.value.key.length !== 2) return null;
  return podMemberSchema.safeParse({ pod: ref.value.key[0], path: ref.value.key[1] }).data ?? null;
};

type Page = RoutePage<"pods">;
type AuthorData = z.output<typeof podsValue>;
type Pods = z.output<typeof podsRosterValue>["pods"];
type Pod = Pods[number];
type MemberRow = { pod: Pod; entry?: Pod["members"][number] };

function matchesView(schema: string | null | undefined, view: Page["view"]) {
  const suffixes =
    view === "families"
      ? [FAMILY_MODEL_SCHEMA, FAMILY_PATCH_SCHEMA]
      : [SCHEDULE_PROFILE_SCHEMA, SCHEDULE_BATCH_SCHEMA];
  return view === "all" || suffixes.some((suffix) => schema?.endsWith(suffix));
}

export function MembersBody({
  pods,
  member,
  view,
  showAll,
  select,
}: {
  pods: Pods | undefined;
  member: PodMember | null;
  view: Page["view"];
  showAll: () => void;
  select: (code: ReturnType<typeof podMemberCode>) => void;
}) {
  const members = useCollection<MemberRow>({
    nodes: useMemo(
      () =>
        (pods ?? []).map((pod) => ({
          key: pod.id,
          item: { pod },
          children: pod.members
            .filter((entry) => matchesView(entry.schema, view))
            .map((entry) => ({
              key: podMemberCode({ pod: pod.id, path: entry.path }),
              item: { pod, entry },
            })),
        })),
      [pods, view],
    ),
    text: ({ pod, entry }) => (entry ? `${pod.name} ${entry.path}` : `${pod.name} ${pod.version}`),
    selected: useMemo(() => new Set(member ? [podMemberCode(member)] : []), [member]),
    onPick: (key) => {
      const picked = podMemberOfCode(key);
      if (picked) select(podMemberCode(picked));
    },
  });
  return (
    <>
      {view !== "all" && (
        <Button kind="quiet" label="Show all Pod members" onPress={showAll}>
          Filtered: {view} · Show all
        </Button>
      )}
      {pods?.flatMap((pod) =>
        pod.diagnostics.map((diagnostic, i) => (
          <p key={`${pod.id}:${i}`} role="alert">
            {pod.name}: {podDiagnostic(diagnostic)}
          </p>
        )),
      )}
      <List
        of={members}
        label="pod members"
        search={{ label: "Search pod members", placeholder: "Search pod members…" }}
        empty={
          <Empty
            story="scope"
            exit={
              view === "all"
                ? "Add a Pod folder under Pods in a content home"
                : "Clear the view filter to see every member"
            }
          >
            {view === "all" ? "No Pod members" : `No ${view} members`}
          </Empty>
        }
        row={({ pod, entry }) =>
          entry
            ? { title: entry.path, meta: entry.schema?.split("/").at(-1) }
            : { title: `${pod.name} · ${pod.version}` }
        }
      />
    </>
  );
}

export function MemberBody({
  surface: s,
  member,
  read,
}: {
  surface: WorkSurface<"pods", typeof podsRouteState.schema>;
  member: PodMember | null;
  read: AuthorData | undefined;
}) {
  const { work, readOnly, onWorkOutcome } = s;
  const { document, target, page } = s.place;
  const [typedOnly, setTypedOnly] = useState(false);
  const [jsonOpen, setJsonOpen] = useState(false);
  const cmd = useCommand();
  const saved = read?.member;
  const { empty, cells, note, refusal } = memberSheet(read, work.doc);
  const typed = cells.filter((cell) => cell.staged);
  const visible = typedOnly ? typed : cells;

  return (
    <section aria-label="Member fields" className="flex min-w-0 flex-col gap-1">
      <PodActionsPanel
        refMember={member}
        view={page.view}
        read={read}
        docKey={document}
        target={target}
        work={work}
        readOnly={readOnly}
      />
      {saved && (
        <div className="flex items-center gap-2">
          {!jsonOpen && !empty && (
            <Button
              kind="quiet"
              pressed={typedOnly}
              label={typedOnly ? "Show every cell" : "Show typed cells only"}
              onPress={() => setTypedOnly(!typedOnly)}
            >
              typed only ({typed.length})
            </Button>
          )}
          <Button
            kind="quiet"
            pressed={jsonOpen}
            label={jsonOpen ? "Hide raw JSON editor" : "Edit raw JSON"}
            onPress={() => setJsonOpen(!jsonOpen)}
          >
            {jsonOpen ? "Fields view" : "JSON editor"}
          </Button>
        </div>
      )}
      {saved && jsonOpen ? (
        <FileEditor
          key={podMemberCode(saved.member)}
          label="Pod member raw JSON"
          work={work}
          saved={{ text: saved.content, sha256: saved.sha256 }}
          refusal={readOnly}
          adoptBasis={basisDoor(
            (input) =>
              cmd.run(handle("settings.observe"), target ?? { kind: "host" }, {
                ...input,
                member: saved.member,
              }),
            work,
          )}
          onOutcome={onWorkOutcome}
        />
      ) : empty ? (
        <p className="text-ink-2">{empty}</p>
      ) : (
        <>
          {note && (
            <p role="note" className="text-ink-2">
              {note}
            </p>
          )}
          {!cells.length && <p className="text-ink-2">This member has no top-level fields.</p>}
          <div className="grid grid-cols-2 items-center gap-1">
            {visible.map((cell) => {
              const props = cellProps(s.cellAt(["fields", cell.row]), z.unknown());
              return (
                <div key={cell.row} className="contents" data-sheet-address={`fields:${cell.row}`}>
                  <span data-hint={cell.note} className="truncate">
                    {cell.label}
                  </span>
                  <Cell
                    {...props}
                    label={cell.label}
                    value={cell.value}
                    model={cell.model}
                    locked={readOnly ?? refusal ?? props.locked}
                    format={(value) =>
                      typeof value === "string" ? value : value == null ? "" : JSON.stringify(value)
                    }
                    parse={(text) => (typeof cell.model === "string" ? text : jsonOrText(text))}
                  />
                </div>
              );
            })}
          </div>
          {typedOnly && !typed.length && (
            <p className="text-ink-2">No typed cells; show every cell to type one.</p>
          )}
        </>
      )}
    </section>
  );
}

function jsonOrText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export function RunsBody({ read, scope }: { read: AuthorData | undefined; scope: Page["runs"] }) {
  const [openRun, setOpenRun] = useState<string | null>(null);
  const runs = read?.runs;
  const of = useCollection({
    nodes: useMemo(() => (runs ?? []).map((item) => ({ key: item.runId, item })), [runs]),
    text: (run) => [run.runId, run.receipt?.operation, run.receipt?.outcome].join(" "),
    selected: useMemo(() => new Set(openRun ? [openRun] : []), [openRun]),
    onPick: (key) => setOpenRun((was) => (was === key ? null : key)),
  });
  const run = runs?.find((r) => r.runId === openRun);
  const memberSha256 = read?.member?.sha256;

  return (
    <>
      <List
        of={of}
        label={scope === "pod" ? "the pod's runs" : "this member's runs"}
        empty={
          <Empty story="scope" exit="apply a spec or draft from its product route">
            {scope === "pod" ? "no runs in this pod" : "no runs for this member"}
          </Empty>
        }
        row={(item) => runRow(item, scope, memberSha256)}
      />
      {run && <RunDetail run={run} memberSha256={memberSha256} />}
    </>
  );
}

export function GoalBody({ read: { unresolved, assumed, result } }: { read: AuthorData }) {
  const greyed = unresolved.length > 0 || result?.kind === "estimate";
  const sources = result?.kind === "estimate" ? result.sources : [];
  return (
    <section aria-label="Goal" className="flex flex-col gap-1">
      <Closers label="unresolved" closers={unresolved} />
      {assumed.length ? <Closers label="assumed" closers={assumed} /> : null}
      <p
        aria-label="Answer"
        aria-disabled={greyed}
        className={greyed ? "text-ink-mute" : undefined}
      >
        {result?.value == null ? "No answer yet" : JSON.stringify(result.value)}
        {sources.length ? ` (estimate from ${sources.join(", ")})` : ""}
      </p>
    </section>
  );
}

function Closers({ label, closers }: { label: string; closers: readonly Closer[] }) {
  const resolverOf = (c: Closer) => (typeof c.resolver === "string" ? c.resolver : c.resolver.op);
  const of = useCollection({
    nodes: closers.map((item) => ({ key: item.id, item })),
    text: (c) => `${c.says} ${resolverOf(c)}`,
    onPick: () => {},
  });
  return (
    <List
      of={of}
      label={label}
      empty={<Empty story="scope" exit="Nothing to resolve">{`nothing ${label}`}</Empty>}
      row={(c) => ({ title: c.says, meta: resolverOf(c) })}
    />
  );
}
