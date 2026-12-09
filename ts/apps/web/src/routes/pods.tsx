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
  type ExecutionTarget,
  type JsonValue,
  type RouteStatePatch,
  type ScheduleApplyResult,
  type ScheduleCaptureResult,
} from "@pe/host-contracts/agent";
import { handle } from "@pe/host-contracts/agent/handle";
import { hostRead } from "@pe/host-contracts/agent/route";
import type { Closer, Goal } from "@pe/host-contracts/agent/slots";
import { Button } from "@pe/kit/lang/button";
import { StateCell } from "@pe/kit/lang/cell";
import { FactChip } from "@pe/kit/lang/chip";
import { CodeEditor } from "@pe/kit/lang/editor";
import { ListView, PlainList, useList } from "@pe/kit/lang/list";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { Pane, PaneSplit } from "@pe/kit/lang/pane";
import type { TeachingLayout } from "@pe/kit/lang/teach";
import { podDiagnostic } from "#/route/readable-refusal";
import {
  familyFoundryHref,
  parseBatchScheduleFiles,
  parseScheduleApplyOutcome,
  podMemberKind,
} from "#/pods/actions";
import { fieldsEmpty, fieldsNote, memberFields } from "#/pods/fields";
import { author, roster } from "#/pods/contract";
import { runRow } from "#/pods/run-row";
import { workCellAt } from "#/work/cell-handle";
import { CommandButton, useReviewedCommand } from "#/work/command-button";
import { useHostRead } from "#/work/host-read";
import { useRouteSearchParams } from "#/work/search-params";
import { useSubjectParam } from "#/work/subject-param";
import { useCommand } from "#/work/use-command";
import { useWorkTimeline } from "#/work/use-timeline";
import { useWork } from "#/work/use-work";
import { WorkRoute } from "#/work/work-route";

const loaded = hostRead(author);
const inventory = hostRead(roster);
const podsViewSchema = z.enum(["all", "schedules", "schedule-capture", "families"]);
type PodsView = z.infer<typeof podsViewSchema>;
type PodsAuthorData = NonNullable<z.output<typeof loaded.output>["value"]>["data"];
type PodsRosterData = NonNullable<z.output<typeof inventory.output>["value"]>["data"];

const PODS_TEACHING: TeachingLayout = {
  id: "pods-root",
  axis: "horizontal",
  target: "start",
  size: 300,
  start: { id: "members", label: "Members", purpose: "Browse installed Pod members" },
  end: {
    id: "pods-right",
    axis: "horizontal",
    target: "end",
    size: 320,
    start: {
      id: "pods-center",
      axis: "vertical",
      target: "end",
      size: 240,
      start: {
        id: "sheet",
        label: "Member fields",
        purpose: "Edit the member’s arbitrary JSON over its saved bytes",
      },
      end: { id: "goal", label: "Goal", purpose: "See what remains before a run" },
    },
    end: { id: "runs", label: "Runs", purpose: "Inspect member or Pod runs" },
  },
};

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
  const chosenMember = () => {
    if (!ref) throw Error("Choose a Pod member first");
    return ref;
  };

  const bandVerbs = [
    <CommandButton
      key="open"
      command={handle("settings.observe")}
      label="Open saved bytes"
      target={hostTarget}
      refusal={ref ? null : "Choose a Pod member first"}
      input={() => ({
        member: chosenMember(),
        sha256: author.value?.member?.sha256,
        replaceEdits: false,
      })}
      onDone={() => author.refresh()}
    />,
    <CommandButton
      key="adopt"
      command={handle("settings.observe")}
      label="Adopt disk bytes and replace edits"
      target={hostTarget}
      refusal={ref ? null : "Choose a Pod member first"}
      input={() => ({
        member: chosenMember(),
        sha256: author.value?.member?.sha256,
        replaceEdits: true,
      })}
      onDone={() => author.refresh()}
    />,
    <CommandButton
      key="save"
      command={handle("settings.write")}
      label="Save staged member"
      target={hostTarget}
      refusal={ref ? null : "Choose a Pod member first"}
      input={() => ({})}
      onDone={() => {
        author.refresh();
        roster.refresh();
      }}
    />,
    <CommandButton
      key="saveNew"
      command={handle("settings.write")}
      label="Save as new member"
      target={hostTarget}
      refusal={ref ? null : "Choose a Pod member first"}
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
      onDone={() => {
        author.refresh();
        roster.refresh();
      }}
    />,
  ];

  const membersList = useList({
    value: roster.reading,
    rowsOf: (data) =>
      data.pods.flatMap((pod) =>
        pod.members
          .filter((entry) => matchesView(entry.schema, view))
          .map((entry) => ({ pod, entry })),
      ),
    keyOf: ({ pod, entry }) => `${pod.id}|${entry.path}`,
    search: ({ pod, entry }) => ({ text: [pod.name, entry.path] }),
    groups: { of: ({ pod }) => `${pod.name} · ${pod.version}` },
    scope: view,
    onPick: ({ pod, entry }) =>
      memberSubject.door.select([podMemberCode({ pod: pod.id, path: entry.path })]),
  });

  const runsList = useList({
    value: author.reading,
    rowsOf: (data) =>
      data.scope.pod === authorArgs.pod &&
      data.scope.path === authorArgs.path &&
      data.scope.runs === authorArgs.runs
        ? data.runs
        : [],
    keyOf: (run) => run.runId,
    search: (run) => ({ text: [run.runId, run.receipt?.operation, run.receipt?.outcome] }),
    scope: `${authorArgs.pod}|${authorArgs.path}|${authorArgs.runs}`,
  });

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
      teaching={PODS_TEACHING}
      documentKey={documentKey}
      revision={ref ? work.revision : undefined}
      context={ref ? <span>{`${ref.pod} · ${ref.path}`}</span> : null}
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
      <PaneSplit
        id="pods-outer"
        axis="horizontal"
        grow
        resize={{ target: "start", defaultSize: 300, minSize: 220 }}
        start={
          <Pane title="Members" scroll="auto" busy={roster.loading}>
            {view !== "all" ? (
              <Button
                kind="quiet"
                label="Show all Pod members"
                onClick={() => setParams({ view: null })}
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
            <ListView
              aria-label="pod members"
              list={membersList}
              search="always"
              empty={{
                message: view === "all" ? "No Pod members" : `No ${view} members`,
                exit:
                  view === "all"
                    ? "Ask Pea to import a Pod .zip with pod.import"
                    : "Clear the view filter to see every member",
              }}
              row={({ pod, entry }) => ({
                label: entry.path,
                active: ref?.pod === pod.id && ref.path === entry.path,
                meta: entry.schema?.split("/").at(-1),
              })}
            />
          </Pane>
        }
        end={
          <PaneSplit
            id="pods-inner"
            axis="horizontal"
            grow
            resize={{ target: "end", defaultSize: 320, minSize: 240 }}
            start={
              <PaneSplit
                id="pods-center"
                axis="vertical"
                grow
                resize={{ target: "end", defaultSize: 240, minSize: 120 }}
                start={
                  <Pane title="Member fields" scroll="auto" busy={author.loading}>
                    <section
                      aria-label="Member fields"
                      className="flex min-w-0 flex-col gap-1 t-small"
                    >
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
                              <CodeEditor
                                value={rawJsonDraft ?? read?.draft ?? "{}"}
                                onChange={(next) => setRawJsonDraft(next)}
                                aria-label="Pod member raw JSON"
                              />
                              <Button
                                kind="quiet"
                                label="Stage raw JSON"
                                refusal={rawJsonDraft === null ? "No edits to stage" : null}
                                onPress={() => void stageRawJson()}
                              >
                                Stage raw JSON
                              </Button>
                            </div>
                          ) : (
                            <>
                              {!cells.length ? (
                                <p className="text-ink-2">This member has no top-level fields.</p>
                              ) : null}
                              <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] items-center gap-1">
                                {cells
                                  .filter((c) => !typedOnly || c.source === "work")
                                  .map((cell) => (
                                    <div
                                      key={cell.row}
                                      className="contents"
                                      data-sheet-address={`fields:${cell.row}`}
                                    >
                                      <span>{cell.label}</span>
                                      <StateCell
                                        cell={workCellAt(work, ["fields", cell.row], {
                                          onOutcome: (outcome) =>
                                            setNotice(outcome.ok ? null : outcome.error),
                                        })}
                                        value={author.reading}
                                        label={cell.label}
                                        model={cell.model}
                                        source="saved file"
                                        scale="row"
                                        capReason={cell.refusal}
                                        note={cell.note}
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
                                  ))}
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
                  <Pane title="Goal" scroll="auto">
                    {read ? <GoalView goal={read as unknown as Goal} /> : null}
                  </Pane>
                }
              />
            }
            end={
              <Pane title="Runs" scroll="auto" busy={author.loading}>
                <Button
                  label="Change run scope"
                  onClick={() => setParams({ runs: runsScope === "pod" ? null : "pod" })}
                >
                  {runsScope === "pod" ? "whole pod" : "this member"}
                </Button>
                <ListView
                  list={runsList}
                  aria-label={runsScope === "pod" ? "the pod's runs" : "this member's runs"}
                  empty={{
                    message:
                      runsScope === "pod" ? "no runs in this pod" : "no runs for this member",
                    exit: "apply a spec or draft from its product route",
                  }}
                  row={(run) => runRow(run, runsScope, read?.member?.sha256)}
                />
              </Pane>
            }
          />
        }
      />
    </WorkRoute>
  );
}

function GoalView({ goal }: { goal: Goal }) {
  const unresolved = goal?.unresolved ?? [];
  const assumed = goal?.assumed ?? [];
  const resolverOf = (c: Closer) => (typeof c.resolver === "string" ? c.resolver : c.resolver.op);
  const unresolvedList = useList({
    items: unresolved,
    keyOf: (c) => c.id,
    search: (c) => ({ text: [c.says, resolverOf(c)] }),
  });
  const assumedList = useList({
    items: assumed,
    keyOf: (c) => c.id,
    search: (c) => ({ text: [c.says, resolverOf(c)] }),
  });
  const result = goal?.result;
  const greyed = unresolved.length > 0 || result?.kind === "estimate";
  const sources = result?.kind === "estimate" ? result.sources : [];
  return (
    <section aria-label="Goal">
      <PlainList
        list={unresolvedList}
        aria-label="unresolved"
        empty={{ message: "nothing unresolved", exit: "Nothing to resolve" }}
        row={(c) => ({ label: c.says, meta: resolverOf(c) })}
      />
      {assumed.length ? (
        <PlainList
          list={assumedList}
          aria-label="assumed"
          empty={{ message: "nothing assumed", exit: "Nothing to resolve" }}
          row={(c) => ({ label: c.says, meta: resolverOf(c) })}
        />
      ) : null}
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
  docKey: import("@pe/host-contracts/agent").DocumentKey | null;
  target: ExecutionTarget | null;
  work: import("#/work/cell-handle").WorkDoor;
  onRefresh: () => void;
}) {
  const kind = podMemberKind(read?.schemaRef, read?.draft);
  const runSchedule = useReviewedCommand({
    command: handle("schedule.apply"),
    label: "Run schedule",
    target,
    refusal: !docKey ? "Connect a Revit document to run" : null,
    present: () => ({
      sentence: refMember
        ? `Create schedule(s) from ${refMember.pod} · ${refMember.path}`
        : "Create schedule(s) from Pod member",
      rows: refMember ? [`${refMember.pod}:${refMember.path}`] : [],
    }),
  });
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
  const activePlan = isSchedule ? (runSchedule.read() ?? null) : null;
  const batchFiles = kind === "schedule-batch" ? parseBatchScheduleFiles(read?.draft) : [];

  const handlePlanRun = async () => {
    setActionError(null);
    setScheduleResult(null);
    try {
      await runSchedule.plan();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  };
  const handleApplyRun = async () => {
    setActionError(null);
    try {
      setScheduleResult(parseScheduleApplyOutcome(await runSchedule.apply()));
      onRefresh();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  };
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
    <div className="flex flex-col gap-2 border-b border-line pb-2 t-small">
      <div className="flex flex-wrap items-center gap-2">
        <FactChip
          title={
            docKey ? "Revit document target is bound" : "Host-only mode; Revit is not connected"
          }
          tone={docKey ? undefined : "caution"}
        >
          {docKey ? "Revit connected" : "Host only"}
        </FactChip>
        {kind !== "other" ? (
          <FactChip title="Detected Pod member spec kind">{kind}</FactChip>
        ) : null}
        {isSchedule ? (
          activePlan ? (
            <>
              <Button
                label="Apply sealed plan"
                busy={runSchedule.pending}
                onClick={() => void handleApplyRun()}
              >
                Apply {kind === "schedule-batch" ? `batch (${batchFiles.length})` : kind}
              </Button>
              <Button kind="quiet" label="Cancel plan" onClick={() => runSchedule.cancel()}>
                Cancel
              </Button>
            </>
          ) : (
            <Button
              label="Run schedule in Revit"
              refusal={runSchedule.refusal}
              busy={runSchedule.pending}
              onClick={() => void handlePlanRun()}
            >
              Run
            </Button>
          )
        ) : null}
        {kind === "family" ? (
          <a href={familyFoundryHref(docKey)} className="underline text-ink-2">
            Run or capture in Family Foundry
          </a>
        ) : null}
        <Button
          kind="quiet"
          pressed={captureOpen}
          label={captureOpen ? "Hide capture controls" : "Capture schedule from Revit"}
          onClick={() => setCaptureOpen((open) => !open)}
        >
          Capture
        </Button>
      </div>
      {activePlan ? (
        <div role="status" className="flex flex-col gap-1 border border-line p-2">
          <span className="font-medium">{activePlan.sentence ?? "Sealed plan ready"}</span>
          {kind === "schedule-batch" && batchFiles.length > 0 ? (
            <div className="flex flex-col gap-0.5 pl-2 face-mono">
              {batchFiles.map((file, idx) => (
                <span key={file}>
                  {idx + 1}. {file}
                </span>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      {captureOpen ? (
        <section
          aria-label="Capture schedule from Revit"
          className="flex flex-wrap items-center gap-2 border border-line p-2"
        >
          <label className="flex items-center gap-1">
            <span className="text-ink-2">Pod</span>
            <input
              aria-label="Target Pod ID"
              className="border border-line bg-transparent px-2 py-0.5 face-mono"
              value={targetPod}
              onChange={(event) => setTargetPod(event.target.value)}
              placeholder="pod-id"
            />
          </label>
          <label className="flex items-center gap-1">
            <span className="text-ink-2">Schedule ID</span>
            <input
              aria-label="Schedule ID"
              className="border border-line bg-transparent px-2 py-0.5 face-mono"
              value={scheduleId}
              onChange={(event) => setScheduleId(event.target.value)}
              placeholder="Element ID"
            />
          </label>
          <Button
            label="Capture schedule into Pod"
            refusal={!docKey ? "Connect a Revit document to capture" : null}
            busy={captureCmd.pending}
            onClick={() => void handleCapture()}
          >
            Capture schedule
          </Button>
        </section>
      ) : null}
      {actionError || runSchedule.failure ? (
        <OutcomeLine
          kind="error"
          label="Action failed"
          says={actionError ?? runSchedule.failure ?? ""}
        />
      ) : null}
      {scheduleResult ? (
        <section
          aria-label="Schedule run receipts"
          className="flex flex-col gap-1 border border-line p-2"
        >
          <OutcomeLine
            kind={scheduleResult.failed > 0 ? "error" : batchStopped ? "advisory" : "receipt"}
            label={
              scheduleResult.batch
                ? batchStopped
                  ? "Batch stopped"
                  : "Batch complete"
                : "Schedule created"
            }
            says={
              scheduleResult.batch
                ? [
                    `${scheduleResult.succeeded} succeeded`,
                    scheduleResult.failed > 0 && `${scheduleResult.failed} failed`,
                    scheduleResult.uncertain > 0 && `${scheduleResult.uncertain} uncertain`,
                    scheduleResult.notRun > 0 && `${scheduleResult.notRun} not run`,
                  ]
                    .filter(Boolean)
                    .join(", ")
                : (scheduleResult.members[0]?.scheduleName ?? "")
            }
          />
        </section>
      ) : null}
      {capturedSchedule ? (
        <OutcomeLine
          kind="receipt"
          label="Captured schedule"
          says={`'${capturedSchedule.scheduleName}' -> ${capturedSchedule.member.pod}:${capturedSchedule.member.path}`}
        />
      ) : null}
    </div>
  );
}
