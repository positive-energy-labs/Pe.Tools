import { useEffect, useRef, useState } from "react";
import { instancesActions, placeCarry, type MachineSession } from "@pe/agent-contracts";
import { Button } from "@pe/kit/lang/button";
import { EmptyState } from "@pe/kit/lang/empty";
import { OutcomeLine, type OutcomeKind } from "@pe/kit/lang/outcome";
import { Scroll } from "@pe/kit/lang/scroll";
import { useEnvironmentReading } from "#/host/environment-state";
import { previousOf } from "#/host/resource-state";
import { OpenControlScope, outcomeOf, useOpenOwner } from "#/machine/context";
import { useLifecycle } from "#/machine/lifecycle";
import { machineOf } from "#/machine/model";
import type { Recents } from "#/machine/open-model";
import { keyOf, selectionOf } from "#/machine/session";
import { useMachine } from "#/machine/use-machine";
import { useDestination } from "#/navigation/state";
import { useShellLine, type ShellLine } from "#/shell/line-scope";
import { RegisterRows } from "./register-rows";

export function RegisterDesk({ focus }: { focus: string | null }) {
  return (
    <OpenControlScope>
      <DeskBody focus={focus} />
    </OpenControlScope>
  );
}

function DeskBody({ focus }: { focus: string | null }) {
  const table = useRef<HTMLDivElement>(null);
  const line = useShellLine();
  const { sessions, idle, recents } = useDeskReadings();
  const { run, outcome } = useRevitLaunch(sessions);
  const documents = line.allDocuments;
  const titles = new Set(documents.map(({ title }) => title.toLowerCase()));
  useEffect(() => {
    if (!focus) return;
    const row = [...(table.current?.querySelectorAll<HTMLElement>("[data-row]") ?? [])].find(
      (element) => element.dataset.row === focus,
    );
    row?.querySelector("button")?.focus({ preventScroll: true });
    row?.scrollIntoView?.({ block: "nearest" });
  }, [focus, line.register?.rows.length]);
  const open = (key: string) => {
    line.chooseDocument(key);
  };
  return (
    <Scroll className="flex-1">
      <div ref={table} data-timetable="">
        {outcome && <OutcomeLine kind={outcome.kind} label={outcome.label} />}
        {!line.revits.length && (
          <EmptyState story="scope" exit="check Revit in Settings">
            No Revit is connected
          </EmptyState>
        )}
        {line.revits.map((revit) => (
          <section key={revit.id} data-row={revit.id} data-tt-group="" aria-label={revit.title}>
            <div data-tt-head="">
              <b>{revit.title}</b>
              <span data-mono="">{revit.label}</span>
              <span className="flex-1" />
              {sessions.map((session) =>
                keyOf(session) === revit.id ? (
                  <RevitVerbs key={revit.id} session={session} />
                ) : null,
              )}
            </div>
            {documents
              .filter((doc) => doc.session === revit.id)
              .map((doc) => (
                <div
                  key={doc.key}
                  data-tt-row=""
                  data-row={doc.key}
                  data-here={doc.here || undefined}
                >
                  <Button
                    kind="quiet"
                    data-tt-doc=""
                    label={doc.title}
                    onClick={() => open(doc.key)}
                  >
                    {doc.title}
                  </Button>
                  <PlaceCards target={doc.key} />
                  <span data-mono="">{doc.here ? "here" : doc.family ? "family" : "project"}</span>
                </div>
              ))}
          </section>
        ))}
        {(line.places.some(({ tab }) => !placeCarry(tab.route, tab.link).target) ||
          line.works.some((item) => item.url && !placeCarry(item.route, item.url).target)) && (
          <section data-tt-group="" aria-label="Places on no document">
            <div data-tt-row="">
              <span>On no document</span>
              <PlaceCards />
            </div>
          </section>
        )}
        <ClosedWork />
        <RegisterRows register={line.register} focus={focus} afterOpen={line.closePanel} />
        {(idle.length > 0 || recents.some((recent) => !titles.has(recent.title.toLowerCase()))) && (
          <section data-tt-group="" aria-label="Open in Revit">
            <div data-tt-head="">
              <b>Open in Revit</b>
            </div>
            {idle.map((year) => (
              <div key={year} data-tt-row="">
                <Button
                  kind="quiet"
                  label={`Start Revit ${year}`}
                  onClick={() => run("start", year)}
                >
                  Start Revit {year}
                </Button>
              </div>
            ))}
            {recents
              .filter((recent) => !titles.has(recent.title.toLowerCase()))
              .map((recent) => (
                <div key={recent.path} data-tt-row="">
                  <Button
                    kind="quiet"
                    label={`Open ${recent.title}`}
                    refusal={recentRefusal(recent)}
                    onClick={() => run("open", recent.year, recent.path)}
                  >
                    {recent.title}
                  </Button>
                  <span data-mono="">{recent.path}</span>
                </div>
              ))}
          </section>
        )}
      </div>
    </Scroll>
  );
}

function PlaceCards({ target }: { target?: string }) {
  const line = useShellLine();
  const doc = target && line.allDocuments.find((document) => document.key === target);
  const places = line.places.filter(({ tab }) => placeCarry(tab.route, tab.link).target === target);
  const work = line.works.filter(
    (item) =>
      item.url &&
      placeCarry(item.route, item.url).target === target &&
      !places.some(({ tab }) => placeCarry(tab.route, tab.link).work === item.id),
  );
  const tools =
    doc && doc.here
      ? line.allTools.filter(
          ({ route, needs }) =>
            !places.some(({ tab }) => tab.route === route) &&
            ((needs !== "family" && needs !== "project") || doc.family === (needs === "family")),
        )
      : [];
  return (
    <div data-cards="">
      {places.map(({ tab, name, context, unwritten }, index) => (
        <Button
          key={tab.id}
          kind="quiet"
          label={name}
          pressed={line.active === tab.id}
          data-tool-card=""
          data-material="card"
          data-tilt={index % 3}
          onClick={() => line.select(tab)}
        >
          <b>{name}</b>
          <span data-card-subject="" className="t-small">
            {context}
          </span>
          {unwritten > 0 && <span data-mono="">{unwritten} not written</span>}
        </Button>
      ))}
      {work.map((item) => (
        <WorkCard key={item.id} work={item} />
      ))}
      {tools.map(({ route, name }) => (
        <Button
          key={route}
          kind="quiet"
          label={`Open ${name}`}
          data-tool-card=""
          data-fresh=""
          onClick={() => line.openTool(route, target)}
        >
          <b>{name}</b>
        </Button>
      ))}
    </div>
  );
}

function ClosedWork() {
  const line = useShellLine();
  const closed = line.works.filter((item) => {
    const target = item.url && placeCarry(item.route, item.url).target;
    return !item.url || (target && !line.allDocuments.some((doc) => doc.key === target));
  });
  return (
    closed.length > 0 && (
      <section data-tt-group="" aria-label="Closed or unavailable Work">
        <div data-tt-head="">
          <b>Closed or unavailable Work</b>
        </div>
        <div data-cards="">
          {closed.map((work) => (
            <WorkCard key={work.id} work={work} />
          ))}
        </div>
      </section>
    )
  );
}

function WorkCard({ work }: { work: ShellLine["works"][number] }) {
  const line = useShellLine();
  const go = useDestination();
  const url = work.url;
  return (
    <Button
      kind="quiet"
      label={work.label}
      data-tool-card=""
      refusal={url ? undefined : (work.reason ?? "Work has no resume address")}
      onClick={() => {
        if (url && go(url)) line.closePanel();
      }}
    >
      <b>{work.label}</b>
      <span data-card-subject="" className="t-small">
        {work.context}
      </span>
      {work.staged > 0 && <span data-mono="">{work.staged} not written</span>}
    </Button>
  );
}

function RevitVerbs({ session }: { session: MachineSession }) {
  const { verbs, strip } = useLifecycle({ session });
  return (
    <>
      <span data-tt-verbs="">{verbs}</span>
      {strip}
    </>
  );
}

export function useDeskReadings() {
  const machine = machineOf(useMachine().reading);
  const { reading } = useEnvironmentReading<Recents>({ kind: "sdk", read: "recents" });
  const recents = previousOf(reading)?.result?.recents ?? [];
  const sessions = machine?.revit.sessions ?? [];
  const { revits } = useShellLine();
  const idle = (machine?.revit.years ?? []).filter(
    (year) =>
      !revits.some((revit) => revit.year === String(year)) &&
      !sessions.some((session) => session.row.year === year),
  );
  return { recents, sessions, idle };
}

export const recentRefusal = (recent: { isCloud: boolean }) =>
  recent.isCloud
    ? "Reopen this cloud document in Revit. Recent files lack its cloud identity."
    : undefined;

export function useRevitLaunch(sessions: readonly MachineSession[]) {
  const owner = useOpenOwner();
  const [outcome, say] = useState<{ kind: OutcomeKind; label: string } | null>(null);
  const run = (kind: "open" | "start", year: number | null, source?: string) => {
    const matches = sessions.filter((session) => year === null || session.row.year === year);
    const into = kind === "open" && matches.length === 1 ? matches[0] : null;
    if (kind === "open" && (matches.length > 1 || (!into && year === null))) {
      say({ kind: "refused", label: "Choose a Revit session to open this document." });
      return;
    }
    const start = { year: String(year), owner: "you", addins: "on" };
    const request =
      kind === "open"
        ? instancesActions["instances.open"].input.parse({
            source,
            into: into ? { session: selectionOf(into.row) } : { start },
          })
        : start;
    say({ kind: "busy", label: kind === "open" ? "Opening document…" : `Starting Revit ${year}…` });
    void owner
      .control(kind, { request, refusal: null })
      .run()
      .then((result) => say(outcomeOf(result)))
      .catch((error: unknown) => say({ kind: "error", label: String(error) }));
  };
  return { run, outcome, say };
}
