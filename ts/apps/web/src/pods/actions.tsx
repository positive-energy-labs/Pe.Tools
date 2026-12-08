import { useEffect, useState } from "react";
import { z } from "zod";
import {
  FAMILY_MODEL_SCHEMA,
  FAMILY_PATCH_SCHEMA,
  SCHEDULE_BATCH_SCHEMA,
  SCHEDULE_PROFILE_SCHEMA,
  routeAddress,
  scheduleApplyResultSchema,
  scheduleCaptureResultSchema,
  type DocumentKey,
  type ScheduleApplyResult,
  type ScheduleCaptureResult,
} from "@pe/agent-contracts";
import { Button } from "@pe/kit/lang/button";
import { FactChip } from "@pe/kit/lang/chip";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { member, type PodsContext } from "./route.ts";

export type PodMemberKind = "schedule" | "schedule-batch" | "family" | "other";

const batchFilesSchema = z.object({ ScheduleFiles: z.array(z.string()) });

export function podMemberKind(schemaRef: string | null | undefined, draft?: string): PodMemberKind {
  if (schemaRef?.endsWith(SCHEDULE_BATCH_SCHEMA)) return "schedule-batch";
  if (schemaRef?.endsWith(SCHEDULE_PROFILE_SCHEMA)) return "schedule";
  if (schemaRef?.endsWith(FAMILY_MODEL_SCHEMA) || schemaRef?.endsWith(FAMILY_PATCH_SCHEMA))
    return "family";
  if (draft) {
    try {
      if (batchFilesSchema.safeParse(JSON.parse(draft.replace(/^\uFEFF/, ""))).success)
        return "schedule-batch";
    } catch {
      /* non-JSON drafts stay "other" */
    }
  }
  return "other";
}

export function parseBatchScheduleFiles(draft: string | undefined): string[] {
  if (!draft) return [];
  try {
    const parsed = batchFilesSchema.safeParse(JSON.parse(draft.replace(/^\uFEFF/, "")));
    if (!parsed.success) return [];
    return parsed.data.ScheduleFiles.filter((entry) => entry.trim().length > 0).map((entry) => {
      const normalized = entry.replace(/\\/g, "/").replace(/^\/+/, "");
      return normalized.startsWith("settings/") ? normalized : `settings/${normalized}`;
    });
  } catch {
    return [];
  }
}

export function parseScheduleApplyOutcome(raw: unknown): ScheduleApplyResult | null {
  const parsed = scheduleApplyResultSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function familyFoundryHref(docKey: DocumentKey | null): string {
  return routeAddress("families").link({}, { target: docKey ?? undefined });
}

export function PodActionsBar({ ctx }: { ctx: PodsContext }) {
  const page = ctx.page.read();
  const ref = member(page);
  const read = ctx.value.value;
  const kind = podMemberKind(read?.schemaRef, read?.draft);
  const docKey = ctx.target?.kind === "document" ? ctx.target.key : null;

  const runSchedule = ctx.verb("runSchedule");
  const captureSchedule = ctx.verb("captureSchedule");

  const [captureOpen, setCaptureOpen] = useState(page.view === "schedule-capture");
  const [targetPod, setTargetPod] = useState(ref?.pod ?? "");
  const [scheduleId, setScheduleId] = useState("");
  const [scheduleResult, setScheduleResult] = useState<ScheduleApplyResult | null>(null);
  const batchStopped = Boolean(scheduleResult?.uncertain || scheduleResult?.notRun);
  const [capturedSchedule, setCapturedSchedule] = useState<ScheduleCaptureResult | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    if (ref?.pod) setTargetPod(ref.pod);
  }, [ref?.pod]);

  useEffect(() => {
    if (page.view === "schedule-capture") setCaptureOpen(true);
  }, [page.view]);

  const isSchedule = kind === "schedule" || kind === "schedule-batch";
  const activePlan = isSchedule ? (runSchedule.read() ?? null) : null;
  const batchFiles = kind === "schedule-batch" ? parseBatchScheduleFiles(read?.draft) : [];
  const runRefusal = !docKey ? "Connect a Revit document to run" : (runSchedule.refusal ?? null);
  const captureRefusal = !docKey
    ? "Connect a Revit document to capture"
    : (captureSchedule.refusal ?? null);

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
      ctx.refresh();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleCapture = async () => {
    setActionError(null);
    setCapturedSchedule(null);
    const pod = targetPod.trim();
    const parsedId = Number.parseInt(scheduleId, 10);
    if (!pod) return setActionError("Choose a target Pod ID before capturing.");
    if (!Number.isInteger(parsedId))
      return setActionError("Enter a Revit schedule element ID before capturing.");
    try {
      const staged = await ctx.cells
        .at(["writeIntent", "schedule.capture"])
        .stage({ pod, scheduleId: parsedId });
      if (staged) return setActionError(staged.message);
      const parsed = scheduleCaptureResultSchema.safeParse(await captureSchedule.run());
      if (parsed.success) setCapturedSchedule(parsed.data);
      ctx.refresh();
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
              refusal={runRefusal}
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
            refusal={captureRefusal}
            busy={captureSchedule.pending}
            onClick={() => void handleCapture()}
          >
            Capture schedule
          </Button>
        </section>
      ) : null}

      {actionError || runSchedule.failure || captureSchedule.failure ? (
        <OutcomeLine
          kind="error"
          label="Action failed"
          says={actionError ?? runSchedule.failure ?? captureSchedule.failure ?? ""}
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
          <div className="flex flex-col gap-0.5">
            {scheduleResult.members.map((entry) => {
              const status = entry.success
                ? "created"
                : entry.uncertain
                  ? "uncertain"
                  : entry.notRun
                    ? "not run"
                    : "failed";
              return (
                <div
                  key={`${entry.pod}:${entry.path}`}
                  className="flex flex-wrap items-center gap-2"
                >
                  <FactChip
                    title={
                      entry.uncertain
                        ? "The schedule may exist in Revit"
                        : `Schedule member ${status}`
                    }
                    tone={entry.success || entry.notRun ? undefined : "caution"}
                  >
                    {status}
                  </FactChip>
                  <span className="face-mono">{entry.path}</span>
                  {entry.success ? (
                    <span className="text-ink-2">
                      {entry.scheduleName} · {entry.appliedFieldCount ?? 0} fields
                      {entry.skipped?.length ? ` · ${entry.skipped.length} skipped` : ""}
                    </span>
                  ) : (
                    <span className="text-ink-2">{entry.error}</span>
                  )}
                </div>
              );
            })}
          </div>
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
