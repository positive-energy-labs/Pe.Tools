import { useEffect, useState } from "react";
import { z } from "zod";
import {
  FAMILY_MODEL_SCHEMA,
  FAMILY_PATCH_SCHEMA,
  SCHEDULE_BATCH_SCHEMA,
  SCHEDULE_PROFILE_SCHEMA,
  familyApplySingleResultSchema,
  familyCaptureResultSchema,
  scheduleApplyResultSchema,
  scheduleCaptureResultSchema,
  type FamilyApplySingleResult,
  type FamilyCaptureResult,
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

function parseFamilyApplyOutcome(raw: unknown): FamilyApplySingleResult | null {
  const parsed = familyApplySingleResultSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function documentKeyOf(ctx: PodsContext): string | null {
  return ctx.target?.kind === "document" ? ctx.target.key : null;
}

export function PodActionsBar({ ctx }: { ctx: PodsContext }) {
  const page = ctx.page.read();
  const ref = member(page);
  const read = ctx.value.value;
  const kind = podMemberKind(read?.schemaRef, read?.draft);
  const docKey = documentKeyOf(ctx);

  const runSchedule = ctx.verb("runSchedule");
  const captureSchedule = ctx.verb("captureSchedule");
  const runFamily = ctx.verb("runFamily");
  const captureFamily = ctx.verb("captureFamily");

  const [captureOpen, setCaptureOpen] = useState(page.view === "schedule-capture");
  const [captureKind, setCaptureKind] = useState<"schedule" | "family">(
    page.view === "families" ? "family" : "schedule",
  );
  const [targetPod, setTargetPod] = useState(ref?.pod ?? "");
  const [scheduleId, setScheduleId] = useState("");
  const [scheduleResult, setScheduleResult] = useState<ScheduleApplyResult | null>(null);
  const [familyResult, setFamilyResult] = useState<FamilyApplySingleResult | null>(null);
  const [capturedSchedule, setCapturedSchedule] = useState<ScheduleCaptureResult | null>(null);
  const [capturedFamily, setCapturedFamily] = useState<FamilyCaptureResult | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    if (ref?.pod) setTargetPod(ref.pod);
  }, [ref?.pod]);

  useEffect(() => {
    if (page.view === "schedule-capture") {
      setCaptureOpen(true);
      setCaptureKind("schedule");
    }
  }, [page.view]);

  const activeRunVerb =
    kind === "schedule" || kind === "schedule-batch"
      ? runSchedule
      : kind === "family"
        ? runFamily
        : null;
  const runRefusal = !docKey ? "Connect a Revit document to run" : (activeRunVerb?.refusal ?? null);
  const batchFiles = kind === "schedule-batch" ? parseBatchScheduleFiles(read?.draft) : [];

  const handlePlanRun = async () => {
    if (!activeRunVerb) return;
    setActionError(null);
    setScheduleResult(null);
    setFamilyResult(null);
    try {
      await activeRunVerb.plan();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleApplyRun = async () => {
    if (!activeRunVerb) return;
    setActionError(null);
    try {
      const outcome = await activeRunVerb.apply();
      if (kind === "schedule" || kind === "schedule-batch") {
        setScheduleResult(parseScheduleApplyOutcome(outcome));
      } else if (kind === "family") {
        setFamilyResult(parseFamilyApplyOutcome(outcome));
      }
      ctx.refresh();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleCapture = async () => {
    setActionError(null);
    setCapturedSchedule(null);
    setCapturedFamily(null);
    const pod = targetPod.trim();
    if (!pod) {
      setActionError("Choose a target Pod ID before capturing.");
      return;
    }
    try {
      if (captureKind === "schedule") {
        const parsedId = Number.parseInt(scheduleId, 10);
        if (!Number.isInteger(parsedId)) {
          setActionError("Enter a Revit schedule element ID before capturing.");
          return;
        }
        const staged = await ctx.cells.at(["writeIntent", "schedule.capture"]).stage({
          pod,
          scheduleId: parsedId,
        });
        if (staged) {
          setActionError(staged.message);
          return;
        }
        const parsed = scheduleCaptureResultSchema.safeParse(await captureSchedule.run());
        if (parsed.success) setCapturedSchedule(parsed.data);
      } else {
        const staged = await ctx.cells.at(["writeIntent", "family.capture"]).stage({ pod });
        if (staged) {
          setActionError(staged.message);
          return;
        }
        const parsed = familyCaptureResultSchema.safeParse(await captureFamily.run());
        if (parsed.success) setCapturedFamily(parsed.data);
      }
      ctx.refresh();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  };

  const captureVerb = captureKind === "schedule" ? captureSchedule : captureFamily;
  const captureRefusal = !docKey
    ? "Connect a Revit document to capture"
    : (captureVerb.refusal ?? null);

  const activePlan = activeRunVerb?.read() ?? null;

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
        {activeRunVerb ? (
          activePlan ? (
            <>
              <Button
                label="Apply sealed plan"
                busy={activeRunVerb.pending}
                onClick={() => void handleApplyRun()}
              >
                Apply {kind === "schedule-batch" ? `batch (${batchFiles.length})` : kind}
              </Button>
              <Button kind="quiet" label="Cancel plan" onClick={() => activeRunVerb.cancel()}>
                Cancel
              </Button>
            </>
          ) : (
            <Button
              label="Run member in Revit"
              refusal={runRefusal}
              busy={activeRunVerb.pending}
              onClick={() => void handlePlanRun()}
            >
              Run
            </Button>
          )
        ) : null}
        <Button
          kind="quiet"
          pressed={captureOpen}
          label={captureOpen ? "Hide capture controls" : "Capture from Revit"}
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
          aria-label="Capture from Revit"
          className="flex flex-col gap-2 border border-line p-2"
        >
          <div className="flex flex-wrap items-center gap-2">
            <Button
              kind="quiet"
              pressed={captureKind === "schedule"}
              label="Capture a schedule"
              onClick={() => setCaptureKind("schedule")}
            >
              Schedule
            </Button>
            <Button
              kind="quiet"
              pressed={captureKind === "family"}
              label="Capture active family"
              onClick={() => setCaptureKind("family")}
            >
              Active family
            </Button>
          </div>
          <label className="flex items-center gap-2">
            <span className="text-ink-2">Pod</span>
            <input
              aria-label="Target Pod ID"
              className="border border-line bg-transparent px-2 py-0.5 face-mono"
              value={targetPod}
              onChange={(event) => setTargetPod(event.target.value)}
              placeholder="pod-id"
            />
          </label>
          {captureKind === "schedule" ? (
            <label className="flex items-center gap-2">
              <span className="text-ink-2">Schedule ID</span>
              <input
                aria-label="Schedule ID"
                className="border border-line bg-transparent px-2 py-0.5 face-mono"
                value={scheduleId}
                onChange={(event) => setScheduleId(event.target.value)}
                placeholder="Element ID"
              />
            </label>
          ) : null}
          <div>
            <Button
              label={
                captureKind === "schedule"
                  ? "Capture schedule into Pod"
                  : "Capture active family into Pod"
              }
              refusal={captureRefusal}
              busy={captureVerb.pending}
              onClick={() => void handleCapture()}
            >
              {captureKind === "schedule" ? "Capture schedule" : "Capture family"}
            </Button>
          </div>
        </section>
      ) : null}

      {actionError || activeRunVerb?.failure || captureVerb.failure ? (
        <OutcomeLine
          kind="error"
          label="Action failed"
          says={actionError ?? activeRunVerb?.failure ?? captureVerb.failure ?? ""}
        />
      ) : null}

      {scheduleResult ? (
        <section
          aria-label="Schedule run receipts"
          className="flex flex-col gap-1 border border-line p-2"
        >
          <OutcomeLine
            kind={scheduleResult.failed > 0 ? "error" : "receipt"}
            label={scheduleResult.batch ? "Batch complete" : "Schedule created"}
            says={
              scheduleResult.batch
                ? `${scheduleResult.succeeded} succeeded, ${scheduleResult.failed} failed`
                : (scheduleResult.members[0]?.scheduleName ?? "")
            }
          />
          <div className="flex flex-col gap-0.5">
            {scheduleResult.members.map((entry) => (
              <div key={`${entry.pod}:${entry.path}`} className="flex flex-wrap items-center gap-2">
                <FactChip
                  title={entry.success ? "Schedule member succeeded" : "Schedule member failed"}
                  tone={entry.success ? undefined : "caution"}
                >
                  {entry.success ? "ok" : "failed"}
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
            ))}
          </div>
        </section>
      ) : null}

      {familyResult ? (
        <section
          aria-label="Family run receipts"
          className="flex flex-col gap-1 border border-line p-2"
        >
          <OutcomeLine
            kind={familyResult.native.reason ? "error" : "receipt"}
            label="Family apply"
            says={
              familyResult.native.reason ??
              `Applied to ${familyResult.native.receipts.map((r) => r.familyName).join(", ")}`
            }
          />
          {familyResult.native.receipts.map((receipt) => (
            <div key={receipt.familyId} className="flex flex-wrap items-center gap-2">
              <FactChip
                title={receipt.converged ? "Family converged" : "Family did not converge"}
                tone={receipt.success && receipt.converged ? undefined : "caution"}
              >
                {receipt.converged ? "converged" : receipt.success ? "residue" : "failed"}
              </FactChip>
              <span>{receipt.familyName}</span>
              <span className="text-ink-2">
                residue {receipt.residue.length}
                {receipt.error ? ` · ${receipt.error}` : ""}
              </span>
            </div>
          ))}
        </section>
      ) : null}

      {capturedSchedule ? (
        <OutcomeLine
          kind="receipt"
          label="Captured schedule"
          says={`'${capturedSchedule.scheduleName}' -> ${capturedSchedule.member.pod}:${capturedSchedule.member.path}`}
        />
      ) : null}

      {capturedFamily ? (
        <OutcomeLine
          kind="receipt"
          label="Captured family"
          says={`'${capturedFamily.familyName}' -> ${capturedFamily.member.pod}:${capturedFamily.member.path} (${capturedFamily.unmodeledCount} unmodeled)`}
        />
      ) : null}
    </div>
  );
}
