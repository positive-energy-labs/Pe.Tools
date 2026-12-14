import { useEffect, useState } from "react";
import type { z } from "zod";
import {
  scheduleCaptureResultSchema,
  type DocumentKey,
  type ExecutionTarget,
  type PodMember,
  type RoutePage,
  type ScheduleApplyResult,
  type ScheduleCaptureResult,
} from "@pe/host-contracts/agent";
import type { podsValue } from "@pe/host-contracts/agent/reads/pods";
import { handle } from "@pe/host-contracts/agent/handle";
import { Button, Chip, Input, OutcomeLine } from "@pe/ui/write";
import { workCellAt, type WorkDoor } from "#/work/cell-handle";
import { ReviewedCommandButton } from "#/work/command-button";
import { useCommand } from "#/work/use-command";
import {
  familyFoundryHref,
  parseBatchScheduleFiles,
  parseScheduleApplyOutcome,
  podMemberKind,
} from "./actions";

type PodsPage = RoutePage<"pods">;

export function PodActionsPanel({
  refMember,
  view,
  read,
  docKey,
  target,
  work,
  readOnly,
}: {
  refMember: PodMember | null;
  view: PodsPage["view"];
  read: z.output<typeof podsValue> | undefined;
  docKey: DocumentKey | null;
  target: ExecutionTarget | null;
  work: WorkDoor;
  readOnly: string | null;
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
    if (!target || !work.key) return;
    const key = work.key;
    const pod = targetPod.trim();
    const parsedId = Number.parseInt(scheduleId, 10);
    if (!pod) return setActionError("Choose a target Pod ID before capturing.");
    if (!Number.isInteger(parsedId))
      return setActionError("Enter a Revit schedule element ID before capturing.");
    try {
      const edit = workCellAt(work, ["writeIntent", "schedule.capture"]).editOf({
        value: { pod, scheduleId: parsedId },
      });
      const staged = await work.apply(edit.patches, { label: edit.label });
      if (!staged.ok) return setActionError(staged.error);
      const outcome = await captureCmd.run(handle("schedule.capture"), target, {
        work: { key, revision: staged.revision },
      });
      if (outcome.kind === "done") {
        const parsed = scheduleCaptureResultSchema.safeParse(outcome.result);
        if (parsed.success) setCapturedSchedule(parsed.data);
      } else if (outcome.kind === "failed") setActionError(outcome.error);
      else if (outcome.kind === "held") setActionError(outcome.notice);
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
            refusal={readOnly ?? (!docKey ? "Connect a Revit document to run" : null)}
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
            refusal={
              readOnly ??
              (!target
                ? "Connect a Revit document to capture"
                : !work.key
                  ? "Choose a Pod member first"
                  : work.doc === undefined
                    ? "Reading Work…"
                    : null)
            }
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
