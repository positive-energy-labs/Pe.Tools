import { useAddressVisit } from "#/route/url";
import { useEffect, useRef, type ReactNode } from "react";
import { useRouterState } from "@tanstack/react-router";
import { GraduationCap } from "lucide-react";
import { linkDocument, type MachineSession } from "@pe/host-contracts/agent";
import { Button } from "@pe/kit/lang/button";
import { EmptyState } from "@pe/kit/lang/empty";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { Scroll } from "@pe/kit/lang/scroll";
import { OpenControlScope } from "#/machine/context";
import { useLifecycle } from "#/machine/lifecycle";
import { keyOf } from "#/machine/session";
import { useDestination } from "#/navigation/state";
import { HELP_CHORD, TutorialFace } from "#/route/help";
import { useFace } from "../desk";
import { useShellLine, type ShellLine } from "../line-scope";
import { RegisterRows } from "../register-rows";
import { recentRefusal, recentRevitTargets, useDeskReadings, useRevitLaunch } from "./model";

/** The whole desk: the open documents' boards, the running Revits, Work without a Place, the
 *  Register, and the way to open a document in Revit. At Home it is the front surface, so the
 *  Tutorial face replaces its body. */
export function WholeDesk(props: {
  top: ReactNode;
  foot: ReactNode;
  boards: ReactNode;
  revealed: string | null;
}) {
  return (
    <OpenControlScope>
      <Body {...props} />
    </OpenControlScope>
  );
}

function Body({
  top,
  foot,
  boards,
  revealed,
}: {
  top: ReactNode;
  foot: ReactNode;
  boards: ReactNode;
  revealed: string | null;
}) {
  const table = useRef<HTMLDivElement>(null);
  const line = useShellLine();
  const { face, toggle } = useFace();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const { sessions, idle, recents, years } = useDeskReadings();
  const { start, open, outcome } = useRevitLaunch();
  useEffect(() => {
    if (!revealed) return;
    const row = table.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(revealed)}"]`);
    row?.querySelector("button")?.focus({ preventScroll: true });
    row?.scrollIntoView?.({ block: "nearest" });
  }, [revealed, line.register?.rows.length]);
  const tutorial = face === "tutorial";
  return (
    <>
      <div data-desk-top="">
        {top}
        <b data-desk-title="">Desk</b>
        <Button
          kind="quiet"
          icon={GraduationCap}
          pressed={tutorial}
          aria-keyshortcuts={HELP_CHORD.hotkey}
          label={tutorial ? "Back to the desk (Alt+/)" : "Tutorial (Alt+/)"}
          onClick={() => void toggle("tutorial")}
        />
      </div>
      <Scroll className="flex-1">
        {tutorial ? (
          <TutorialFace name="Desk" pathname={pathname} />
        ) : (
          <div ref={table} data-desk-whole="">
            {outcome && <OutcomeLine kind={outcome.kind} label={outcome.label} />}
            {boards}
            <section aria-label="Revit" data-desk-section="">
              <h2>Revit</h2>
              {!line.revits.length && (
                <EmptyState story="scope" exit="start Revit below, or check Revit in Settings">
                  No Revit is connected
                </EmptyState>
              )}
              {line.revits.map((revit) => (
                <div key={revit.id} data-row={revit.id} data-desk-revit="">
                  <b>{revit.title}</b>
                  <span data-mono="">{revit.label}</span>
                  <span className="flex-1" />
                  {sessions.map((session) =>
                    keyOf(session) === revit.id ? (
                      <RevitVerbs key={revit.id} session={session} />
                    ) : null,
                  )}
                </div>
              ))}
            </section>
            <LooseWork />
            <RegisterRows register={line.register} focus={revealed} />
            {(idle.length > 0 || recents.length > 0) && (
              <section aria-label="Open in Revit" data-desk-section="">
                <h2>Open in Revit</h2>
                {idle.map((year) => (
                  <div key={year} data-desk-recent="">
                    <Button kind="quiet" label={`Start Revit ${year}`} onClick={() => start(year)}>
                      Start Revit {year}
                    </Button>
                  </div>
                ))}
                {recents.map((recent) => {
                  const refusal = recentRefusal(recent);
                  const targets = recentRevitTargets(recent, sessions, years);
                  return (
                    <div key={recent.path} data-desk-recent="" className="flex-wrap">
                      <b>{recent.title}</b>
                      <span data-mono="">{recent.path}</span>
                      {targets.map(({ into, label }) => (
                        <Button
                          key={JSON.stringify(into)}
                          kind="quiet"
                          label={`Open ${recent.title} in ${label}`}
                          refusal={refusal}
                          onClick={() => open(recent.selector, into)}
                        >
                          {label}
                        </Button>
                      ))}
                      {!targets.length && (
                        <span>{refusal ?? "No available Revit for this document"}</span>
                      )}
                    </div>
                  );
                })}
              </section>
            )}
          </div>
        )}
      </Scroll>
      {foot}
    </>
  );
}

/** Work no Place holds: on an open document, or kept read-only while its document is closed. */
function LooseWork() {
  const line = useShellLine();
  const held = new Set(line.places.map(({ tab }) => tab.work ?? undefined));
  const work = line.works.filter((item) => !held.has(item.id));
  // Work is open when it can resume: on no document, or on one that is open.
  const open = (item: (typeof work)[number]) => {
    if (!item.url) return false;
    const target = linkDocument(new URL(item.url, "http://place.invalid").searchParams);
    return !target || line.allDocuments.some((doc) => doc.key === target);
  };
  const groups = [
    { label: "Work without a Place", items: work.filter(open) },
    { label: "Closed or unavailable Work", items: work.filter((item) => !open(item)) },
  ].filter((group) => group.items.length);
  return groups.map((group) => (
    <section key={group.label} aria-label={group.label} data-desk-section="">
      <h2>{group.label}</h2>
      <div data-desk-cards="">
        {group.items.map((item) => (
          <WorkCard key={item.id} work={item} />
        ))}
      </div>
    </section>
  ));
}

function WorkCard({ work }: { work: ShellLine["works"][number] }) {
  const go = useDestination();
  const visit = useAddressVisit();
  return (
    <Button
      kind="quiet"
      label={work.label}
      data-desk-work=""
      refusal={work.url ? undefined : (work.reason ?? "Work has no resume address")}
      onClick={() => work.url && go(work.url, visit())}
    >
      <b>{work.label}</b>
      <span className="t-small">{work.context}</span>
      {work.staged > 0 && <span data-mono="">{work.staged} not written</span>}
    </Button>
  );
}

function RevitVerbs({ session }: { session: MachineSession }) {
  const { verbs, strip } = useLifecycle({ session });
  return (
    <>
      <span data-desk-verbs="">{verbs}</span>
      {strip}
    </>
  );
}
