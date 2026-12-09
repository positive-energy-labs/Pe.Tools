import { useContext, useMemo, type ReactNode } from "react";
import type { DocumentKey } from "@pe/host-contracts/agent";
import { KeyScopeHost, ScopeKeys, actionScopeKeys } from "@pe/kit/keys";
import { AttentionDocument } from "@pe/kit/lang/attention";
import { OutcomeDetails } from "@pe/kit/lang/outcome";
import { declaredTeaching, type TeachingLayout } from "@pe/kit/lang/teach";
import { TeachReference } from "@pe/kit/lang/use-teach";
import { RouteVisibility } from "@pe/web-kernel/shell/activity";
import { SubjectDoor, type AdmittedSubject } from "@pe/web-kernel/shell/subject";
import { RouteBand } from "#/navigation/route-controls";
import { SituationBand, TimelineButtons, type TimelineOwner } from "./situation-band";
import { HistoryControls, ShellTimelineBand } from "./shell-timeline";

/**
 * Shared chrome shell for every plain migrated Work route (ADR 0067, Contract 3).
 * Renders inside `R4Frame` using plain `<PaneSplit>` children (ZERO `GraphLayoutView`,
 * ZERO `TypedMount`, ZERO `TypedShell`), wiring:
 * - `SituationBand` (revision `r{N}`, status/alerts, route verbs, shared undo/redo + timeline)
 * - `Mod+Z` / `Mod+Shift+Z` / `Mod+Y` undo/redo hotkeys
 * - `declaredTeaching(layout)` for `Alt+/` Tutorial
 * - `AttentionDocument` and optional `SubjectDoor` for One Find & sentence line
 */
export function WorkRoute({
  route,
  teaching,
  documentKey,
  revision,
  context,
  status,
  verbs = [],
  timeline,
  recorded,
  subjectDoor,
  children,
}: {
  readonly route: string;
  readonly teaching: TeachingLayout;
  readonly documentKey: DocumentKey | null;
  readonly revision?: number;
  readonly context?: ReactNode;
  readonly status?: {
    readonly says: string | null;
    readonly blocked?: boolean;
    readonly detail?: string | null;
    readonly readiness?: "ready" | "pending" | "blocked";
  };
  readonly verbs?: readonly ReactNode[];
  readonly timeline?: TimelineOwner | null;
  readonly recorded?: ReactNode;
  readonly subjectDoor?: AdmittedSubject | null;
  readonly children: ReactNode;
}) {
  const visible = useContext(RouteVisibility);
  const reference = useMemo(() => declaredTeaching(teaching), [teaching]);
  const doc = documentKey ?? `${route}:unbound`;
  const timelineNode =
    visible && timeline ? (
      documentKey ? (
        <ShellTimelineBand
          key={documentKey}
          document={documentKey}
          owner={timeline}
          recorded={recorded}
        />
      ) : (
        <>
          <TimelineButtons owner={timeline} />
          <HistoryControls owner={timeline} document={null} recorded={recorded} />
        </>
      )
    ) : null;

  const content = (
    <AttentionDocument value={doc}>
      <TeachReference value={reference}>
        <KeyScopeHost
          id={`route:${route}`}
          hidden={!visible}
          className="flex min-h-0 flex-1 flex-col"
        >
          {timeline ? (
            <ScopeKeys
              keys={actionScopeKeys(
                (["undo", "redo"] as const).map((direction) => ({
                  id: `work.${direction}`,
                  label: direction,
                  bindings: direction === "undo" ? ["Mod+Z"] : ["Mod+Shift+Z", "Mod+Y"],
                  options: { ignoreInputs: true },
                  invoke: () => {
                    if (visible) void timeline.stepTimeline(direction);
                  },
                })),
              )}
            />
          ) : null}
          {!status?.says && (
            <span
              hidden
              aria-label="Route readiness"
              data-readiness={status?.readiness ?? "ready"}
            />
          )}
          <RouteBand route={route}>
            <div className="min-w-0 [&>[data-slot=situation-band]]:flex-wrap [&_[data-slot=situation-alerts]]:min-w-0 [&_[data-slot=shell-timeline]]:min-w-min [&_[data-slot=shell-timeline-controls]]:shrink-0">
              <SituationBand
                context={
                  <>
                    {context}
                    {revision !== undefined ? <span>{`r${revision}`}</span> : null}
                  </>
                }
                alerts={
                  status?.says ? (
                    <div className="min-w-0 whitespace-normal wrap-anywhere">
                      <span
                        role={status.blocked ? "alert" : "status"}
                        aria-label="Route readiness"
                        data-readiness={status.readiness ?? (status.blocked ? "blocked" : "ready")}
                      >
                        {status.says}
                      </span>
                      <OutcomeDetails detail={status.detail ?? null} />
                    </div>
                  ) : null
                }
                verbs={verbs}
                timeline={timelineNode}
              />
            </div>
          </RouteBand>
          <div className="flex size-full min-h-0 min-w-0 flex-1 flex-col">{children}</div>
        </KeyScopeHost>
      </TeachReference>
    </AttentionDocument>
  );

  return subjectDoor ? (
    <SubjectDoor.Provider value={subjectDoor}>{content}</SubjectDoor.Provider>
  ) : (
    content
  );
}
