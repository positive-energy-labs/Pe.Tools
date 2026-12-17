/**
 * What a Timeline mark opens when it has more to say than one address: an alternative's provenance
 * and why it stands rejected (the host's durable reason, its pins, what its Work changed against the
 * point it forked from, read through `decision.compare`), or a sync's content status and the designs
 * it reaches (`document.sync.impact`).
 */
import { useEffect, useState } from "react";
import type {
  DocumentKey,
  ShellTimelineEvent,
  ShellTimelineTarget,
} from "@pe/host-contracts/agent";
import { OutcomeLine } from "@pe/ui/write";
import { browserAddress } from "#/route/url";
import {
  callExplicit,
  compareHref,
  crossingHref,
  pathText,
  valueText,
  workName,
  type CompareResult,
} from "./decision";
import { SyncImpactCheck } from "./sync-impact";

type AlternativeTarget = Extract<ShellTimelineTarget, { kind: "alternative" }>;

/**
 * `?at=<point>` on the route on screen: the document as that point sealed it. The Place on screen
 * stays named, so Live returns to it even when its document is no longer open.
 */
export function atHref(pathname: string, document: DocumentKey, point: string) {
  const place = browserAddress().searchParams.get("place");
  return `${pathname}?${new URLSearchParams({ ...(place && { place }), target: document, at: point })}`;
}

/** What the alternative's revision changed against its base point, from the one compare owner. */
function useWorkAgainstBase(document: DocumentKey, target: AlternativeTarget) {
  const [state, setState] = useState<{ result?: CompareResult; error?: string } | null>(null);
  useEffect(() => {
    const attempt = new AbortController();
    callExplicit(
      "decision.compare",
      {
        document,
        left: { kind: "point", pointId: target.basePointId },
        right: { kind: "alternative", alternativeId: target.id, revision: target.revision },
      },
      attempt.signal,
    )
      .then((result) => attempt.signal.aborted || setState({ result }))
      .catch(
        (e: unknown) =>
          attempt.signal.aborted || setState({ error: e instanceof Error ? e.message : String(e) }),
      );
    return () => attempt.abort();
  }, [document, target.basePointId, target.id, target.revision]);
  return state;
}

export function AlternativeDetail(p: {
  event: ShellTimelineEvent;
  target: AlternativeTarget;
  pathname: string;
}) {
  const document = p.event.scope.document;
  const base = useWorkAgainstBase(document, p.target);
  const alternative = { kind: "alternative", alternativeId: p.target.id } as const;
  const changes = base?.result?.diff.workChanges ?? [];
  const rehearsal = base?.result?.right.rehearsals.find((r) => r.answering);
  return (
    <div
      className="grid max-w-md gap-1 p-gutter text-small wrap-anywhere"
      data-alternative-detail={p.target.id}
      data-rejected={p.target.reason ? "true" : "false"}
    >
      <span className="font-strong">
        {p.event.label} · r{p.target.revision}
      </span>
      {p.target.reason ? (
        <span data-tone="alarm" data-rejection>
          Rejected: {p.target.reason}
        </span>
      ) : (
        <span className="text-ink-2">Not rejected: no blocked pin or refused rehearsal kept</span>
      )}
      <span>
        Forked from History point{" "}
        <a href={atHref(p.pathname, document, p.target.basePointId)}>
          {p.target.basePointId.slice(0, 8)}
        </a>
      </span>
      {p.target.pins.map((pin) => (
        <a key={pin} href={crossingHref(pin)} data-alternative-pin={pin}>
          Open kept crossing {pin.slice(0, 8)}
        </a>
      ))}
      {base === null ? (
        <OutcomeLine kind="busy" text="Reading what this revision changed" />
      ) : base.error ? (
        <OutcomeLine kind="error" text={base.error} />
      ) : (
        <div className="grid" data-alternative-work>
          {changes.length ? (
            changes.flatMap((c) => [
              ...c.changed.map((d) => (
                <span key={`${workName(c.key)}:${JSON.stringify(d.path)}`} className="font-mono">
                  {workName(c.key)} › {pathText(d.path)}: {valueText(d.left)} → {valueText(d.right)}
                </span>
              )),
              ...(c.added.length || c.removed.length || c.presence !== "both"
                ? [
                    <span key={`${workName(c.key)}:shape`}>
                      {workName(c.key)}:{" "}
                      {c.presence === "right"
                        ? "staged only in this alternative"
                        : `${c.added.length} added · ${c.removed.length} removed`}
                    </span>,
                  ]
                : []),
            ])
          ) : (
            <span className="text-ink-2">Same Work as its base point</span>
          )}
          <span>
            {rehearsal
              ? `Rehearsal ${rehearsal.state}${rehearsal.reason ? `: ${rehearsal.reason}` : ""}`
              : "No rehearsal answers this revision"}
          </span>
        </div>
      )}
      <a
        href={compareHref(document, { kind: "point", pointId: p.target.basePointId }, alternative)}
      >
        Compare with its base point
      </a>
      <a href={compareHref(document, alternative, { kind: "live" })}>Compare with today</a>
    </div>
  );
}

export function SyncDetail(p: { event: ShellTimelineEvent; previous: string | null }) {
  return (
    <div
      className="grid max-w-md gap-1 p-gutter text-small wrap-anywhere"
      data-sync-detail={p.event.source.id}
    >
      <span className="font-strong">{p.event.label}</span>
      {p.event.detail && <span>{p.event.detail}</span>}
      {p.previous ? (
        <SyncImpactCheck
          document={p.event.scope.document}
          before={p.previous}
          after={p.event.source.id}
        />
      ) : (
        <span className="text-ink-2">The first sync this host holds: nothing to compare with</span>
      )}
    </div>
  );
}
