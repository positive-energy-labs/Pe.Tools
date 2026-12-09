import { useContext, useRef, type ReactNode } from "react";
import type { DocumentKey } from "@pe/agent-contracts";
import { AttentionDocument } from "@pe/web-kernel/attention";
// Dated exception (ADR 0069, closes at ub-routes): the seven unported routes still declare their
// panes as a kit layout. The manual reads `data-teach` from the DOM, so nothing here reads it.
import type { TeachingLayout } from "@pe/kit/lang/teach";
import { OutcomeLine, press, useKeys } from "@pe/ui/write";
import { RouteVisibility } from "@pe/web-kernel/shell/activity";
import { SubjectDoor, type AdmittedSubject } from "@pe/web-kernel/shell/subject";
import { RouteBand } from "#/navigation/route-controls";
import { SituationBand, TimelineButtons, type TimelineOwner } from "./situation-band";
import { HistoryControls, ShellTimelineBand } from "./shell-timeline";

/**
 * Shared chrome shell for every plain migrated Work route (ADR 0067, Contract 3).
 * Renders inside `R4Frame` around the route's panes, wiring:
 * - `SituationBand` (revision `r{N}`, the status line, route verbs, shared undo/redo + timeline)
 * - `Mod+Z` / `Mod+Shift+Z` / `Mod+Y` press the band's named undo/redo, scoped to the shown route
 * - `AttentionDocument` and optional `SubjectDoor` for One Find & sentence line
 */
export function WorkRoute({
  route,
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
  /** Optional since ub-frame: a ported route declares its regions as `Pane` `id`/`help` instead. */
  readonly teaching?: TeachingLayout;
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
  const scope = useRef<HTMLDivElement>(null);
  // The key presses the band's command, so it shows the same busy and outcome as the button.
  const step = (direction: "undo" | "redo") => () => void press(`--pe.work.${direction}`, "human");
  useKeys(
    [
      { chord: "Mod+Z", label: "undo", run: step("undo") },
      { chord: "Mod+Shift+Z", label: "redo", run: step("redo") },
      { chord: "Mod+Y", label: "redo", run: step("redo") },
    ],
    scope,
    { enabled: visible && !!timeline },
  );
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
        <span className="flex items-center gap-1 justify-self-end">
          <HistoryControls recorded={recorded} />
          <TimelineButtons owner={timeline} />
        </span>
      )
    ) : null;

  const content = (
    <AttentionDocument value={doc}>
      <div ref={scope} className="flex min-h-0 flex-1 flex-col">
        {!status?.says && (
          <span hidden aria-label="Route readiness" data-readiness={status?.readiness ?? "ready"} />
        )}
        <RouteBand route={route}>
          <SituationBand
            context={
              <>
                {context}
                {revision !== undefined ? <span data-revision>{`r${revision}`}</span> : null}
              </>
            }
            alerts={
              status?.says ? (
                <span
                  aria-label="Route readiness"
                  data-readiness={status.readiness ?? (status.blocked ? "blocked" : "ready")}
                  className="flex min-w-0 flex-1"
                >
                  <OutcomeLine
                    kind={status.blocked ? "error" : "advisory"}
                    text={status.says}
                    detail={status.detail ?? undefined}
                  />
                </span>
              ) : null
            }
            verbs={verbs}
            timeline={timelineNode}
          />
        </RouteBand>
        <div className="flex size-full min-h-0 min-w-0 flex-1 flex-col">{children}</div>
      </div>
    </AttentionDocument>
  );

  return subjectDoor ? (
    <SubjectDoor.Provider value={subjectDoor}>{content}</SubjectDoor.Provider>
  ) : (
    content
  );
}
