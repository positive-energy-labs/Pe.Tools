/**
 * Which alternatives a sync reaches (`document.sync.impact`): what two syncs changed, joined by
 * element `uniqueId`, and each affected alternative with the host's reason. A missed capture or a
 * missing post-sync picture is said as a gap; nothing unswept is ever called unaffected.
 */
import { useState } from "react";
import type { DocumentKey } from "@pe/host-contracts/agent";
import { Button, OutcomeLine } from "@pe/ui/write";
import { callExplicit, compareHref, feet, type SyncImpact } from "./decision";

export function SyncImpactCheck(p: { document: DocumentKey; before: string; after: string }) {
  const [state, setState] = useState<{ busy?: true; impact?: SyncImpact; error?: string }>({});
  const check = async () => {
    setState({ busy: true });
    try {
      const impact = await callExplicit("document.sync.impact", {
        before: p.before,
        after: p.after,
        document: p.document,
      });
      setState({ impact });
    } catch (error) {
      setState({ error: error instanceof Error ? error.message : String(error) });
    }
  };
  return (
    <div className="grid gap-1" data-sync-impact={state.impact?.status ?? ""}>
      <Button
        kind="quiet"
        label="Check which designs this sync reaches"
        busy={state.busy}
        onPress={() => void check()}
      >
        Check impact
      </Button>
      {state.error && <OutcomeLine kind="error" text={state.error} />}
      {state.impact && <ImpactReport document={p.document} impact={state.impact} />}
    </div>
  );
}

function ImpactReport({ document, impact }: { document: DocumentKey; impact: SyncImpact }) {
  if (impact.status === "gap")
    return (
      <div role="status" data-tone="caution" className="grid">
        {impact.gaps.map((gap) => (
          <span key={gap.occurrenceId}>
            Gap{gap.at ? ` · ${new Date(gap.at).toLocaleString()}` : ""}: {gap.reason}
          </span>
        ))}
      </div>
    );
  const moved = [
    ...impact.arrived.map((r) => `${r.uniqueId} arrived`),
    ...impact.departed.map((r) => `${r.uniqueId} departed`),
    ...impact.moved.map((r) => `${r.uniqueId} moved`),
    ...impact.changed.map((r) => `${r.uniqueId} changed`),
  ];
  return (
    <div className="grid gap-1 text-small">
      <span>
        {moved.length ? moved.join(" · ") : "Same content: nothing arrived, departed or moved"} ·{" "}
        {impact.unchanged} unchanged
      </span>
      {impact.observationGap && (
        <span role="status" data-tone="caution">
          Not swept again: {impact.observationGap}
        </span>
      )}
      <span className="text-ink-2">
        Each kept crossing and proposed round run was swept alone over the observed post-sync model
      </span>
      {impact.affectedAlternatives.map(({ alternative, findings, unknowns }) => (
        <div key={alternative.id} data-impact-affected={alternative.name} className="grid">
          <span className="font-strong" data-tone="caution">
            Alternative {alternative.name} r{alternative.revision} is affected
          </span>
          {findings.map((f) => (
            <span key={`${f.uniqueId}:${f.effect}:${f.edit ?? f.pin ?? ""}`}>
              {f.reason}
              {f.verdict ? ` · ${f.verdict} · ${feet(f.minClearanceFt)}` : ""}
            </span>
          ))}
          <Unknowns items={unknowns} />
          <a
            href={compareHref(
              document,
              { kind: "alternative", alternativeId: alternative.id },
              { kind: "live" },
            )}
          >
            Compare Alternative {alternative.name} with today
          </a>
        </div>
      ))}
      {impact.otherAlternatives.map(({ alternative, status, reason, unknowns }) => (
        <div key={alternative.id} data-impact-other={alternative.name} className="grid">
          <span>
            Alternative {alternative.name} r{alternative.revision}: {status}
            {reason ? ` · ${reason}` : ""}
          </span>
          <Unknowns items={unknowns} />
        </div>
      ))}
    </div>
  );
}

/** What stays unresolved beside the findings: never folded into "unaffected". */
function Unknowns({ items }: { items: readonly string[] }) {
  return items.map((item) => (
    <span key={item} className="text-ink-2" data-impact-unknown>
      Unknown: {item}
    </span>
  ));
}
