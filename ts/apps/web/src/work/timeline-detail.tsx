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
  const { adoption } = p.target;
  // The event's own revision (0 for its fork): what this mark is about, here and in Compare.
  const alternative = {
    kind: "alternative",
    alternativeId: p.target.id,
    revision: p.target.revision,
  } as const;
  const changes = base?.result?.diff.workChanges ?? [];
  return (
    <div className="grid min-w-0 gap-1 text-small" data-alternative-detail={p.target.id}>
      <span className="font-strong">
        {p.event.label}
        {!adoption && ` · r${p.target.revision}`}
      </span>
      {adoption && (
        <span>
          Published{" "}
          {adoption.published
            .map(({ key, revision }) => `${workName(key)} r${revision}`)
            .join(", ")}
        </span>
      )}
      {adoption?.kind === "adopted-with-skips" && (
        <span data-tone="caution">
          Spatial proposals left on the alternative:{" "}
          {adoption.skipped.map(({ id }) => id).join(", ")}
        </span>
      )}
      {/* What this revision's kept evidence says, as the host read it. Evidence is never a decision. */}
      {p.target.evidence.length ? (
        p.target.evidence.map((e) => (
          <span
            key={`${e.kind}:${e.subject}`}
            data-evidence={e.kind}
            data-tone={
              e.kind === "unreadable-input"
                ? "caution"
                : e.kind === "blocked-crossing" || e.state === "refused" || e.state === "incident"
                  ? "alarm"
                  : undefined
            }
          >
            {e.text}
          </span>
        ))
      ) : (
        <span className="text-ink-2" data-evidence="none">
          No blocked crossing, unreadable input or rehearsal kept for this revision
        </span>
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
    <div className="grid min-w-0 gap-1 text-small" data-sync-detail={p.event.source.id}>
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
