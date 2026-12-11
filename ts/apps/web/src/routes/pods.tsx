import { useEffect, useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import {
  FAMILY_MODEL_SCHEMA,
  FAMILY_PATCH_SCHEMA,
  SCHEDULE_BATCH_SCHEMA,
  SCHEDULE_PROFILE_SCHEMA,
  memberWork,
  podMemberCode,
  podMemberOfCode,
  scheduleCaptureResultSchema,
  settingsRouteState,
  type DocumentKey,
  type ExecutionTarget,
  type JsonValue,
  type RouteStatePatch,
  type ScheduleApplyResult,
  type ScheduleCaptureResult,
} from "@pe/host-contracts/agent";
import { handle } from "@pe/host-contracts/agent/handle";
import { hostRead } from "@pe/host-contracts/agent/route";
import type { Closer, Goal } from "@pe/host-contracts/agent/slots";
import { JsonEditor } from "@pe/ui/editor";
import { List, useCollection } from "@pe/ui/list";
import { ArtifactFrame, Pane, Split } from "@pe/ui/pane";
import { Button, Cell, Chip, Empty, Input, OutcomeLine, type CommandName } from "@pe/ui/write";
import { podDiagnostic } from "#/route/readable-refusal";
import {
  familyFoundryHref,
  parseBatchScheduleFiles,
  parseScheduleApplyOutcome,
  podMemberKind,
} from "#/pods/actions";
import { fieldsEmpty, fieldsNote, memberFields } from "#/pods/fields";
import { author, roster } from "#/pods/contract";
import { RunDetail, runRow } from "#/pods/run-row";
import { cellProps, workCellAt, type WorkDoor } from "#/work/cell-handle";
import { ReviewedCommandButton, said } from "#/work/command-button";
import { useHostRead } from "#/work/host-read";
import { useRouteSearchParams } from "#/work/search-params";
import { useSubjectParam } from "#/work/subject-param";
import { useCommand, type CommandRef } from "#/work/use-command";
import { useWorkTimeline } from "#/work/use-timeline";
import { useWork } from "#/work/use-work";
import { WorkRoute } from "#/work/work-route";

const loaded = hostRead(author);
const inventory = hostRead(roster);
const podsViewSchema = z.enum(["all", "schedules", "schedule-capture", "families"]);
type PodsView = z.infer<typeof podsViewSchema>;
type PodsAuthorData = NonNullable<z.output<typeof loaded.output>["value"]>["data"];
type PodsRosterData = NonNullable<z.output<typeof inventory.output>["value"]>["data"];
type PodEntry = PodsRosterData["pods"][number]["members"][number];

function matchesView(schema: string | null | undefined, view: PodsView): boolean {
  if (view === "all") return true;
  if (view === "schedules" || view === "schedule-capture")
    return Boolean(
      schema?.endsWith(SCHEDULE_PROFILE_SCHEMA) || schema?.endsWith(SCHEDULE_BATCH_SCHEMA),
    );
  return Boolean(schema?.endsWith(FAMILY_MODEL_SCHEMA) || schema?.endsWith(FAMILY_PATCH_SCHEMA));
}

const jsonOrText = (text: string) => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

export const Route = createFileRoute("/pods")({
  component: PodsRoute,
});

export function PodsRoute() {
  const { params, setParams, documentKey, target, fixture } = useRouteSearchParams("/pods");
  const memberSubject = useSubjectParam("member", params, setParams, { multiple: false });
  const ref = memberSubject.ids[0] ? podMemberOfCode(memberSubject.ids[0]) : null;
  const runsScope: "member" | "pod" = params.get("runs") === "pod" ? "pod" : "member";
  const view: PodsView = podsViewSchema.safeParse(params.get("view")).data ?? "all";
  const [notice, setNotice] = useState<string | null>(null);
  const [typedOnly, setTypedOnly] = useState(false);
  const [rawJsonOpen, setRawJsonOpen] = useState(false);
  const [rawJsonDraft, setRawJsonDraft] = useState<string | null>(null);
  const [openRun, setOpenRun] = useState<string | null>(null);

  const workBinding = useMemo(() => (ref ? { work: memberWork(ref) } : null), [ref]);
  const work = useWork(workBinding, { route: "pods", schema: settingsRouteState.schema });
  const watchWorks = useMemo(() => (ref ? [work.key] : []), [ref, work.key]);

  const roster = useHostRead<PodsRosterData>(inventory, {}, { target, fixture, watchWorks });
  const authorArgs = useMemo(
    () => ({ pod: ref?.pod ?? "", path: ref?.path ?? "", runs: runsScope }),
    [ref?.pod, ref?.path, runsScope],
  );
  const author = useHostRead<PodsAuthorData>(loaded, authorArgs, {
    target,
    fixture,
    watchWorks,
  });

  const timeline = useWorkTimeline({
    works: watchWorks,
    document: documentKey,
    route: "pods",
    work: ref ? work : null,
  });

  const hostTarget: ExecutionTarget = target ?? { kind: "host" };
  const chosen = ref ? null : "Choose a Pod member first";
  const refreshBoth = () => {
    author.refresh();
    roster.refresh();
  };
  const bandVerbs = [
    <HostVerb
      key="open"
      name="--pe.pods.open"
      command={handle("settings.observe")}
      label="Open saved bytes"
      target={hostTarget}
      refusal={chosen}
      input={() => ({ member: ref, sha256: author.value?.member?.sha256, replaceEdits: false })}
      onDone={() => author.refresh()}
    />,
    <HostVerb
      key="adopt"
      name="--pe.pods.adopt"
      command={handle("settings.observe")}
      label="Adopt disk bytes and replace edits"
      target={hostTarget}
      refusal={chosen}
      input={() => ({ member: ref, sha256: author.value?.member?.sha256, replaceEdits: true })}
      onDone={() => author.refresh()}
    />,
    <HostVerb
      key="save"
      name="--pe.pods.save"
      command={handle("settings.write")}
      label="Save staged member"
      target={hostTarget}
      refusal={chosen}
      input={() => ({})}
      onDone={refreshBoth}
    />,
    <HostVerb
      key="saveNew"
      name="--pe.pods.save-new"
      command={handle("settings.write")}
      label="Save as new member"
      target={hostTarget}
      refusal={chosen}
      input={() =>
        ref
          ? {
              destination: {
                pod: ref.pod,
                path: ref.path.replace(/(\.json)?$/, `.${crypto.randomUUID()}.json`),
              },
            }
          : {}
      }
      onDone={refreshBoth}
    />,
  ];

  type Member = { pod: PodsRosterData["pods"][number]; entry?: PodEntry };
  const memberKey = (pod: string, path: string) => `${pod}|${path}`;
  const members = useCollection<Member>({
    nodes: useMemo(
      () =>
        (roster.value?.pods ?? []).map((pod) => ({
          key: pod.id,
          item: { pod },
          children: pod.members
            .filter((entry) => matchesView(entry.schema, view))
            .map((entry) => ({ key: memberKey(pod.id, entry.path), item: { pod, entry } })),
        })),
      [roster.value, view],
    ),
    text: ({ pod, entry }) => (entry ? `${pod.name} ${entry.path}` : `${pod.name} ${pod.version}`),
    selected: useMemo(() => new Set(ref ? [memberKey(ref.pod, ref.path)] : []), [ref]),
    onPick: (key) => {
      const [pod, ...path] = key.split("|");
      memberSubject.door.select([podMemberCode({ pod: pod!, path: path.join("|") })]);
    },
  });

  const runsRead = author.value;
  const runs =
    runsRead &&
    runsRead.scope.pod === authorArgs.pod &&
    runsRead.scope.path === authorArgs.path &&
    runsRead.scope.runs === authorArgs.runs
      ? runsRead.runs
      : [];
  const runsList = useCollection({
    nodes: useMemo(() => runs.map((item) => ({ key: item.runId, item })), [runs]),
    text: (run) => [run.runId, run.receipt?.operation, run.receipt?.outcome].join(" "),
    selected: useMemo(() => new Set(openRun ? [openRun] : []), [openRun]),
    onPick: (key) => setOpenRun((was) => (was === key ? null : key)),
  });
  const run = runs.find((r) => r.runId === openRun);

  const read = author.value;
  const empty = read ? fieldsEmpty(read) : "Pick a member on the left to edit its Work";
  const cells = !empty && read ? memberFields(read, work.doc) : [];
  const note = !empty && read ? fieldsNote(read) : null;

  const stageRawJson = async () => {
    if (!ref || rawJsonDraft === null) return;
    const patches: RouteStatePatch[] = [
      { path: ["fields", "", "edit"], value: { value: rawJsonDraft } as JsonValue },
    ];
    const outcome = await work.apply(patches, { label: "Edit raw JSON" });
    if (!outcome.ok) setNotice(outcome.error);
    else {
      setNotice(null);
      setRawJsonDraft(null);
      author.refresh();
    }
  };

  return (
    <WorkRoute
      route="pods"
      documentKey={documentKey}
      revision={ref ? work.revision : undefined}
      context={ref ? <span className="truncate">{`${ref.pod} · ${ref.path}`}</span> : null}
      status={{
        says: notice ?? work.error ?? author.error ?? roster.error ?? null,
        blocked: Boolean(notice || work.error || author.error || roster.error),
        detail: notice ?? work.error ?? author.error ?? roster.error ?? null,
        readiness:
          work.error || author.error || roster.error
            ? "blocked"
            : author.loading || roster.loading
              ? "pending"
              : "ready",
      }}
      verbs={bandVerbs}
      timeline={timeline.owner}
      subjectDoor={memberSubject.door}
    >
      <Split
        id="pods-outer"
        axis="row"
        sized={{ side: "start", px: 300 }}
        startSide={{ floor: 220 }}
        start={
          <Pane
            id="pods-members"
            title="Members"
            help="Browse installed Pod members"
            scroll="auto"
            busy={roster.loading}
          >
            {view !== "all" ? (
              <Button
                kind="quiet"
                label="Show all Pod members"
                onPress={() => setParams({ view: null })}
              >
                Filtered: {view} · Show all
              </Button>
            ) : null}
            {roster.value?.pods.flatMap((pod) =>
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
                      ? "Ask Pea to import a Pod .zip with pod.import"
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
          </Pane>
        }
        end={
          <Split
            id="pods-inner"
            axis="row"
            sized={{ side: "end", px: 320 }}
            startSide={{ floor: 180 }}
            endSide={{ floor: 240 }}
            start={
              <Split
                id="pods-center"
                axis="column"
                sized={{ side: "end", px: 240 }}
                endSide={{ floor: 120 }}
                start={
                  <Pane
                    id="pods-sheet"
                    title="Member fields"
                    help="Edit the member’s arbitrary JSON over its saved bytes"
                    scroll="auto"
                    busy={author.loading}
                  >
                    <section aria-label="Member fields" className="flex min-w-0 flex-col gap-1">
                      <PodActionsPanel
                        refMember={ref}
                        view={view}
                        read={read}
                        docKey={documentKey}
                        target={target}
                        work={work}
                        onRefresh={() => author.refresh()}
                      />
                      {empty ? (
                        <p className="text-ink-2">{empty}</p>
                      ) : (
                        <>
                          {note ? (
                            <p role="note" className="text-ink-2">
                              {note}
                            </p>
                          ) : null}
                          <div className="flex items-center gap-2">
                            <Button
                              kind="quiet"
                              pressed={typedOnly}
                              label={typedOnly ? "Show every cell" : "Show typed cells only"}
                              onPress={() => setTypedOnly(!typedOnly)}
                            >
                              typed only ({cells.filter((c) => c.source === "work").length})
                            </Button>
                            <Button
                              kind="quiet"
                              pressed={rawJsonOpen}
                              label={rawJsonOpen ? "Hide raw JSON editor" : "Edit raw JSON"}
                              onPress={() => {
                                setRawJsonOpen((was) => !was);
                                setRawJsonDraft(null);
                              }}
                            >
                              {rawJsonOpen ? "Fields view" : "JSON editor"}
                            </Button>
                          </div>
                          {rawJsonOpen ? (
                            <div className="flex flex-col gap-2">
                              <ArtifactFrame label="Pod member raw JSON">
                                <JsonEditor
                                  value={rawJsonDraft ?? read?.draft ?? "{}"}
                                  onChange={(next) => setRawJsonDraft(next)}
                                  aria-label="Pod member raw JSON"
                                />
                              </ArtifactFrame>
                              <Button
                                label="Stage raw JSON"
                                refusal={rawJsonDraft === null ? "No edits to stage" : null}
                                onPress={() => void stageRawJson()}
                              />
                            </div>
                          ) : (
                            <>
                              {!cells.length ? (
                                <p className="text-ink-2">This member has no top-level fields.</p>
                              ) : null}
                              <div className="grid grid-cols-2 items-center gap-1">
                                {cells
                                  .filter((c) => !typedOnly || c.source === "work")
                                  .map((cell) => {
                                    const handle = workCellAt(work, ["fields", cell.row], {
                                      onOutcome: (outcome) =>
                                        setNotice(outcome.ok ? null : outcome.error),
                                    });
                                    const props = cellProps(handle, z.unknown());
                                    return (
                                      <div
                                        key={cell.row}
                                        className="contents"
                                        data-sheet-address={`fields:${cell.row}`}
                                      >
                                        <span data-hint={cell.note} className="truncate">
                                          {cell.label}
                                        </span>
                                        <Cell
                                          {...props}
                                          label={cell.label}
                                          value={cell.value}
                                          model={cell.model}
                                          locked={cell.refusal ?? props.locked}
                                          format={(value) =>
                                            typeof value === "string"
                                              ? value
                                              : value == null
                                                ? ""
                                                : JSON.stringify(value)
                                          }
                                          parse={(text) =>
                                            typeof cell.model === "string" ? text : jsonOrText(text)
                                          }
                                        />
                                      </div>
                                    );
                                  })}
                              </div>
                              {typedOnly && !cells.some((c) => c.source === "work") ? (
                                <p className="text-ink-2">
                                  No typed cells; show every cell to type one.
                                </p>
                              ) : null}
                            </>
                          )}
                        </>
                      )}
                    </section>
                  </Pane>
                }
                end={
                  <Pane
                    id="pods-goal"
                    title="Goal"
                    help="See what remains before a run"
                    scroll="auto"
                  >
                    {read ? <GoalView goal={read as unknown as Goal} /> : null}
                  </Pane>
                }
              />
            }
            end={
              <Pane
                id="pods-runs"
                title="Runs"
                help="Inspect member or Pod runs; open one to see its outcome and outputs"
                scroll="auto"
                busy={author.loading}
                actions={
                  <Button
                    label="Change run scope"
                    onPress={() => setParams({ runs: runsScope === "pod" ? null : "pod" })}
                  >
                    {runsScope === "pod" ? "whole pod" : "this member"}
                  </Button>
                }
              >
                <List
                  of={runsList}
                  label={runsScope === "pod" ? "the pod's runs" : "this member's runs"}
                  empty={
                    <Empty story="scope" exit="apply a spec or draft from its product route">
                      {runsScope === "pod" ? "no runs in this pod" : "no runs for this member"}
                    </Empty>
                  }
                  row={(r) => runRow(r, runsScope, read?.member?.sha256)}
                />
                {run ? <RunDetail run={run} memberSha256={read?.member?.sha256} /> : null}
              </Pane>
            }
          />
        }
      />
    </WorkRoute>
  );
}

/** A direct host command as a named write `Button`: one press runs it; the host's answer lands in its slot. */
function HostVerb(p: {
  name: CommandName;
  command: CommandRef;
  label: string;
  target: ExecutionTarget;
  refusal: string | null;
  input: () => Record<string, unknown>;
  onDone: () => void;
}) {
  const cmd = useCommand();
  return (
    <Button
      name={p.name}
      label={p.label}
      refusal={p.refusal}
      act={async () => {
        const outcome = await cmd.run(p.command, p.target, p.input());
        p.onDone();
        return said(outcome);
      }}
    />
  );
}

function GoalView({ goal }: { goal: Goal }) {
  const unresolved = goal?.unresolved ?? [];
  const assumed = goal?.assumed ?? [];
  const result = goal?.result;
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

function PodActionsPanel({
  refMember,
  view,
  read,
  docKey,
  target,
  work,
  onRefresh,
}: {
  refMember: { readonly pod: string; readonly path: string } | null;
  view: PodsView;
  read: PodsAuthorData | undefined;
  docKey: DocumentKey | null;
  target: ExecutionTarget | null;
  work: WorkDoor;
  onRefresh: () => void;
}) {
  const kind = podMemberKind(read?.schemaRef, read?.draft);
  const captureCmd = useCommand();
  const [captureOpen, setCaptureOpen] = useState(view === "schedule-capture");
  const [targetPod, setTargetPod] = useState(refMember?.pod ?? "");
  const [scheduleId, setScheduleId] = useState("");
  const [scheduleResult, setScheduleResult] = useState<ScheduleApplyResult | null>(null);
  const batchStopped = Boolean(scheduleResult?.uncertain || scheduleResult?.notRun);
  const [capturedSchedule, setCapturedSchedule] = useState<ScheduleCaptureResult | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    if (refMember?.pod) setTargetPod(refMember.pod);
  }, [refMember?.pod]);
  useEffect(() => {
    if (view === "schedule-capture") setCaptureOpen(true);
  }, [view]);

  const isSchedule = kind === "schedule" || kind === "schedule-batch";
  const batchFiles = kind === "schedule-batch" ? parseBatchScheduleFiles(read?.draft) : [];

  const handleCapture = async () => {
    setActionError(null);
    setCapturedSchedule(null);
    if (!target) return setActionError("Connect a Revit document to capture");
    const pod = targetPod.trim();
    const parsedId = Number.parseInt(scheduleId, 10);
    if (!pod) return setActionError("Choose a target Pod ID before capturing.");
    if (!Number.isInteger(parsedId))
      return setActionError("Enter a Revit schedule element ID before capturing.");
    try {
      const staged = await workCellAt(work, ["writeIntent", "schedule.capture"]).stage({
        pod,
        scheduleId: parsedId,
      });
      if (staged) return setActionError(staged.message);
      const outcome = await captureCmd.run(handle("schedule.capture"), target, {});
      if (outcome.kind === "done") {
        const parsed = scheduleCaptureResultSchema.safeParse(outcome.result);
        if (parsed.success) setCapturedSchedule(parsed.data);
      } else if (outcome.kind === "failed") setActionError(outcome.error);
      else if (outcome.kind === "held") setActionError(outcome.notice);
      onRefresh();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <div className="flex flex-col gap-2 border-b border-line pb-2">
      <div className="flex flex-wrap items-center gap-2">
        <Chip
          hint={
            docKey ? "Revit document target is bound" : "Host-only mode; Revit is not connected"
          }
          tone={docKey ? undefined : "caution"}
        >
          {docKey ? "Revit connected" : "Host only"}
        </Chip>
        {kind !== "other" ? <Chip hint="Detected Pod member spec kind">{kind}</Chip> : null}
        {kind === "family" ? (
          <a href={familyFoundryHref(docKey)} className="text-ink-2 underline">
            Run or capture in Family Foundry
          </a>
        ) : null}
        <Button
          kind="quiet"
          pressed={captureOpen}
          label={captureOpen ? "Hide capture controls" : "Capture schedule from Revit"}
          onPress={() => setCaptureOpen((open) => !open)}
        >
          Capture
        </Button>
        {/* The named button goes last: its outcome slot takes the row's rest. */}
        {isSchedule ? (
          <ReviewedCommandButton
            name="--pe.pods.run-schedule"
            command={handle("schedule.apply")}
            label="Run schedule"
            target={target}
            work={work}
            refusal={!docKey ? "Connect a Revit document to run" : null}
            present={() => ({
              sentence: refMember
                ? `Create schedule(s) from ${refMember.pod} · ${refMember.path}`
                : "Create schedule(s) from Pod member",
              rows: batchFiles.length
                ? batchFiles.map((file, idx) => `${idx + 1}. ${file}`)
                : refMember
                  ? [`${refMember.pod}:${refMember.path}`]
                  : [],
            })}
            onDone={(outcome) => {
              setScheduleResult(
                outcome.kind === "done" ? parseScheduleApplyOutcome(outcome.result) : null,
              );
              onRefresh();
            }}
          />
        ) : null}
      </div>
      {captureOpen ? (
        <section
          aria-label="Capture schedule from Revit"
          className="flex flex-wrap items-center gap-2 border border-line p-2"
        >
          <label className="flex items-center gap-1">
            <span className="text-ink-2">Pod</span>
            <Input
              aria-label="Target Pod ID"
              value={targetPod}
              onChange={(event) => setTargetPod(event.target.value)}
              placeholder="pod-id"
            />
          </label>
          <label className="flex items-center gap-1">
            <span className="text-ink-2">Schedule ID</span>
            <Input
              aria-label="Schedule ID"
              value={scheduleId}
              onChange={(event) => setScheduleId(event.target.value)}
              placeholder="Element ID"
            />
          </label>
          <Button
            label="Capture schedule into Pod"
            refusal={!docKey ? "Connect a Revit document to capture" : null}
            busy={captureCmd.pending}
            onPress={() => void handleCapture()}
          >
            Capture schedule
          </Button>
        </section>
      ) : null}
      {actionError ? <OutcomeLine kind="error" text={`Action failed · ${actionError}`} /> : null}
      {scheduleResult ? (
        <OutcomeLine
          kind={scheduleResult.failed > 0 ? "error" : batchStopped ? "advisory" : "ok"}
          text={[
            scheduleResult.batch
              ? batchStopped
                ? "Batch stopped"
                : "Batch complete"
              : "Schedule created",
            ...(scheduleResult.batch
              ? [
                  `${scheduleResult.succeeded} succeeded`,
                  scheduleResult.failed > 0 && `${scheduleResult.failed} failed`,
                  scheduleResult.uncertain > 0 && `${scheduleResult.uncertain} uncertain`,
                  scheduleResult.notRun > 0 && `${scheduleResult.notRun} not run`,
                ]
              : [scheduleResult.members[0]?.scheduleName]),
          ]
            .filter(Boolean)
            .join(" · ")}
        />
      ) : null}
      {capturedSchedule ? (
        <OutcomeLine
          kind="ok"
          text={`Captured schedule '${capturedSchedule.scheduleName}' -> ${capturedSchedule.member.pod}:${capturedSchedule.member.path}`}
        />
      ) : null}
    </div>
  );
}
