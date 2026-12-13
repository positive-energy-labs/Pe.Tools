import { Button, Chip } from "@pe/ui/write";
import type { LaunchOptions, PreflightReport } from "../fixtures/types.ts";

export function PreflightDiagnostics(p: {
  report: PreflightReport;
  onPatchOptions: (patch: Partial<LaunchOptions>) => void;
}) {
  if (p.report.issues.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5">
      {p.report.issues.map((issue, idx) => (
        <div
          key={`${issue.code}-${idx}`}
          data-damage={issue.severity === "blocker" ? "" : undefined}
          data-ground={issue.severity === "blocker" ? undefined : "recess"}
          className="flex flex-wrap items-start justify-between gap-2 rounded-(--radius) border border-line px-2.5 py-1.5"
        >
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <Chip
                tone={
                  issue.severity === "blocker"
                    ? "alarm"
                    : issue.severity === "caution"
                      ? "caution"
                      : "pea"
                }
              >
                {issue.code}
              </Chip>
              <strong className="text-prose">{issue.headline}</strong>
            </div>
            <p className="mt-0.5 text-ink-2">{issue.detail}</p>
          </div>
          {issue.fixAction && (
            <Button
              kind={issue.severity === "blocker" ? "commit" : "framed"}
              label={issue.fixAction.label}
              onPress={() => p.onPatchOptions(issue.fixAction!.patch)}
            />
          )}
        </div>
      ))}
    </div>
  );
}

export function LiveOutcomeBanner(p: {
  outcome: {
    kind: "ok" | "refused" | "plan" | "held";
    text: string;
    code?: string;
    detail?: string;
  } | null;
}) {
  if (!p.outcome) return null;
  const tone =
    p.outcome.kind === "ok"
      ? "done"
      : p.outcome.kind === "refused"
        ? "alarm"
        : p.outcome.kind === "plan"
          ? "caution"
          : "pea";
  return (
    <div
      role={p.outcome.kind === "refused" ? "alert" : "status"}
      data-ground="artifact"
      className="flex flex-wrap items-baseline gap-2 border-b border-line px-gutter py-1 text-small"
    >
      <Chip tone={tone}>{p.outcome.code ?? p.outcome.kind}</Chip>
      <span className="min-w-0 flex-1 truncate">{p.outcome.text}</span>
      {p.outcome.detail && (
        <details className="text-ink-2">
          <summary className="cursor-pointer font-mono text-[11px]">details</summary>
          <pre className="mt-1 whitespace-pre-wrap font-mono text-[11px] text-ink-2">
            {p.outcome.detail}
          </pre>
        </details>
      )}
    </div>
  );
}
