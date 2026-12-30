import { useAddressVisit } from "#/route/url";
import { useEffect, useRef, type ReactNode } from "react";
import { GraduationCap } from "lucide-react";
import { linkDocument } from "@pe/host-contracts/agent";
import { Button, Empty, OutcomeLine } from "@pe/ui/write";
import { LostRevitNotices } from "#/machine/lifecycle";
import { SessionHealth, sessionKey, sessionRow } from "#/machine/revit";
import { OpenModels } from "./open-models";
import { useDestination } from "#/navigation/state";
import { HELP_CHORD, useFace } from "../desk";
import { glyph } from "#/frame/glyph";
import { useShellLine, type ShellLine } from "../line-scope";
import { DeskBandView } from "./desk-band";
import { OpenReview } from "./open-review";
import { useDeskReadings, useRevitLaunch } from "./model";

export function WholeDesk({
  visible,
  top,
  foot,
  boards,
  revealed,
}: {
  visible: boolean;
  top: ReactNode;
  foot: ReactNode;
  boards: ReactNode;
  revealed: string | null;
}) {
  const table = useRef<HTMLDivElement>(null);
  const line = useShellLine();
  const { face, toggle } = useFace();
  const readings = useDeskReadings();
  const { sessions, failures, refusal } = readings;
  const launch = useRevitLaunch(refusal);
  const { outcome } = launch;
  const pending = line.revits.filter(
    (bridge) => !sessions.some((s) => s.attachment?.session === bridge.id),
  );
  const revealedSession = visible && sessions.find((session) => sessionRow(session) === revealed);
  const target = revealedSession ? sessionKey(revealedSession) : null;
  useEffect(() => {
    if (!revealed || !target) return;
    const row = table.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(revealed)}"]`);
    row?.querySelector("button")?.focus({ preventScroll: true });
    row?.scrollIntoView?.({ block: "nearest" });
  }, [revealed, target]);
  return (
    <>
      <div data-desk-top="">
        {top}
        <b data-desk-title="">Desk</b>
        <Button
          kind="quiet"
          icon={glyph(GraduationCap)}
          iconOnly
          pressed={face === "tutorial"}
          aria-keyshortcuts={HELP_CHORD.hotkey}
          label={`${HELP_CHORD.label} (Alt+/)`}
          onPress={() => toggle("tutorial")}
        />
      </div>
      <DeskBandView
        visible={visible}
        revealed={revealed}
        workspace={
          <div ref={table} data-desk-whole="">
            {outcome && <OutcomeLine kind={outcome.kind} text={outcome.label} />}
            {Object.entries(failures).map(
              ([text, why]) =>
                why && <OutcomeLine key={text} kind="error" text={text} detail={why} />,
            )}
            <OpenModels readings={readings} launch={launch} visible={visible} />
            <section aria-label="Revit" data-desk-section="">
              <h2>
                Revit windows <span data-mono="">{sessions.length + pending.length}</span>
              </h2>
              {!pending.length && !sessions.length && (
                <Empty story="scope" exit="Start a window or choose a model above">
                  {readings.loading ? "Checking Revit windows…" : "No Revit window found"}
                </Empty>
              )}
              <LostRevitNotices sessions={sessions} />
              {sessions.map((session) => (
                <SessionHealth key={sessionKey(session)} session={session} refusal={refusal} desk />
              ))}
              {pending.map((revit) => (
                <div key={revit.id} data-row={revit.id} className="flex flex-wrap gap-2 py-2">
                  <b>{revit.title}</b>
                  <span data-mono="">{revit.label}</span>
                  <span className="text-small text-ink-2">Session details unavailable</span>
                </div>
              ))}
            </section>
            {boards}
            <LooseWork />
          </div>
        }
      />
      <OpenReview launch={launch} />
      {foot}
    </>
  );
}

function LooseWork() {
  const line = useShellLine();
  const held = new Set(line.places.map(({ tab }) => tab.work ?? undefined));
  const work = line.works.filter((item) => !held.has(item.id));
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
      onPress={() => work.url && go(work.url, visit())}
    >
      <b>{work.label}</b>
      <span className="text-small">{work.context}</span>
      {work.staged > 0 && <span data-mono="">{work.staged} not written</span>}
    </Button>
  );
}
