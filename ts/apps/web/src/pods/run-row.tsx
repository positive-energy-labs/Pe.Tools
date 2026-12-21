import type { RowParts } from "@pe/ui/list";
import { OutcomeLine, type Outcome } from "@pe/ui/write";
import type { Immutable } from "@pe/host-contracts/agent";
import type { Run } from "#/route/pods";

function runSource(run: Immutable<Run>, memberSha256?: string): string {
  const receipt = run.receipt;
  if (!receipt) return "receipt unreadable";
  if (receipt.origin === "SuppliedDraft") return "draft · filed nowhere";
  if (receipt.origin === "Operation") return "operation input · no member";
  if (!receipt.memberSha256) return "source not recorded";
  const bytes = receipt.memberSha256 === memberSha256 ? " · these bytes" : " · older bytes";
  return `${receipt.memberSha256.slice(0, 12)}${memberSha256 ? bytes : ""}`;
}

export function runRow(
  run: Immutable<Run>,
  scope: "member" | "pod",
  memberSha256?: string,
): RowParts {
  const id = <span className="font-mono">{run.runId}</span>;
  return run.receipt
    ? {
        title: `${run.receipt.operation} · ${run.receipt.outcome}`,
        sub: [
          runSource(run, memberSha256),
          scope === "pod" && run.receipt.memberPath ? run.receipt.memberPath : null,
          ...(run.receipt.outputs ?? []),
        ]
          .filter(Boolean)
          .join(" · "),
        meta: id,
      }
    : { title: "receipt unreadable", sub: run.error ?? "unreadable", meta: id, failed: true };
}

const KIND = { Succeeded: "ok", Failed: "error", Cancelled: "advisory" } as const;

export function RunDetail({ run, memberSha256 }: { run: Immutable<Run>; memberSha256?: string }) {
  const r = run.receipt;
  const outcome: Outcome = r
    ? {
        kind: KIND[r.outcome],
        text: `${r.operation} · ${r.outcome}`,
        detail: r.reason ?? undefined,
      }
    : { kind: "error", text: "receipt unreadable", detail: run.error ?? undefined };
  return (
    <section
      aria-label={`Run ${run.runId}`}
      className="flex flex-col gap-1 border-t border-line py-2"
    >
      <OutcomeLine {...outcome} />
      <p className="text-ink-2">{runSource(run, memberSha256)}</p>
      <ul>
        {(r?.outputs ?? []).map((output) => (
          <li key={output} className="font-mono">
            {output}
          </li>
        ))}
      </ul>
      <p className="truncate font-mono text-ink-2">{run.receiptPath}</p>
    </section>
  );
}
