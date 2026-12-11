import { useState } from "react";
import {
  instancesActions,
  type InstancesStart,
  type MachineSession,
  placeSearch,
  type DocumentKey,
  type Place,
} from "@pe/host-contracts/agent";
import { useSubjects } from "@pe/web-kernel/shell/subject";
import { registeredPlace } from "#/shell/places";
import { useEnvironmentReading } from "#/host/environment-state";
import { previousOf } from "#/work/host-reading";
import { outcomeOf, useOpenOwner } from "#/machine/context";
import { machineOf } from "#/machine/model";
import { modelRows, type Recents } from "#/machine/open-model";
import { executionRefusal, nameOf, pidOf, selectionOf } from "#/machine/session";
import { useMachine } from "#/machine/use-machine";
import { routeManifest } from "@pe/host-contracts/agent/route-manifest";
import { useShellLine, type ShellLine } from "../line-scope";
import { stagesOf } from "#/shell/places";

export function useDeskReadings() {
  const machine = machineOf(useMachine().reading);
  const { reading } = useEnvironmentReading<Recents>({ kind: "sdk", read: "recents" });
  const sessions = machine?.revit.sessions ?? [];
  const recents = modelRows(sessions, previousOf(reading)?.result?.recents ?? []).filter(
    (row) => row.openIn === null,
  );
  const { revits } = useShellLine();
  const years = machine?.revit.years ?? [];
  const idle = years.filter(
    (year) =>
      !revits.some((revit) => revit.year === String(year)) &&
      !sessions.some((session) => session.row.year === year),
  );
  return { recents, sessions, idle, years };
}

export const recentRefusal = (recent: { cloud: boolean }) =>
  recent.cloud
    ? "Reopen this cloud document in Revit. Recent files lack its cloud identity."
    : undefined;

const newRevit = (year: number): InstancesStart => ({
  year: String(year),
  owner: "you",
  addins: "on",
});

type RevitDestination =
  | { session: ReturnType<typeof selectionOf> }
  | { start: ReturnType<typeof newRevit> };

export function recentRevitTargets(
  recent: { lastYear: number | null },
  sessions: readonly MachineSession[],
  years: readonly number[],
) {
  return [
    ...sessions
      .filter(
        ({ row }) =>
          !executionRefusal(row) && (recent.lastYear === null || recent.lastYear === row.year),
      )
      .map(({ row }) => ({
        label: `Revit ${row.year} · ${row.case === "observed-active" ? `PID ${pidOf(row)}` : nameOf(row)}`,
        into: { session: selectionOf(row) } satisfies RevitDestination,
      })),
    ...years
      .filter((year) => recent.lastYear === null || recent.lastYear === year)
      .map((year) => ({
        label: `New Revit ${year}`,
        into: { start: newRevit(year) } satisfies RevitDestination,
      })),
  ];
}

export function useRevitLaunch() {
  const owner = useOpenOwner();
  const [outcome, say] = useState<{
    kind: ReturnType<typeof outcomeOf>["kind"] | "busy" | "error";
    label: string;
  } | null>(null);
  const run = (
    kind: "open" | "start",
    request: Readonly<Record<string, unknown>>,
    label: string,
  ) => {
    say({ kind: "busy", label });
    void owner
      .control(kind, { request, refusal: null })
      .run()
      .then((result) => say(outcomeOf(result)))
      .catch((error: unknown) => say({ kind: "error", label: String(error) }));
  };
  return {
    start: (year: number) => run("start", newRevit(year), `Starting Revit ${year}…`),
    open: (source: string, into: RevitDestination) =>
      run(
        "open",
        instancesActions["instances.open"].input.parse({ source, into }),
        "Opening document…",
      ),
    outcome,
    say,
  };
}

/** One open Place as the desk draws it: its tool, what tells it apart, and its document. */
export type DeskPlace = Readonly<{
  id: string;
  tab: Place;
  tool: string;
  page: string | null;
  subject: { noun: string; value: string | null } | null;
  opened: string;
  unwritten: number;
  /** The document key the Place is bound to, or null when it follows the window's. */
  target: string | null;
  /** What tells this Place from a same-named one, in plain words. */
  tell: string;
}>;

/** One open document and the Places on it. */
export type DeskDoc = Readonly<{
  key: DocumentKey;
  title: string;
  family: boolean;
  here: boolean;
  revit: string;
  places: readonly DeskPlace[];
}>;

const clock = (at: string) =>
  new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

function placeOf(entry: ShellLine["places"][number]): Omit<DeskPlace, "tell"> {
  const { tab } = entry;
  const query = placeSearch(tab, registeredPlace(tab.route));
  const decl = routeManifest.find((item) => item.key === tab.route);
  return {
    id: tab.id,
    tab,
    tool: decl?.title ?? entry.name,
    page: stagesOf(tab.route).find((item) => item.id === query.get("stage"))?.word ?? null,
    subject: null,
    opened: clock(tab.at),
    unwritten: entry.unwritten,
    target: tab.document,
  };
}

/** Same-named Places are told apart by subject, then page, then the order they were opened in. */
function told(places: Omit<DeskPlace, "tell">[]): DeskPlace[] {
  return places.map((place) => {
    const twins = places
      .filter(
        (other) =>
          other.tool === place.tool &&
          other.subject?.value === place.subject?.value &&
          other.page === place.page,
      )
      .sort((a, b) => a.tab.at.localeCompare(b.tab.at));
    const parts = [
      place.subject?.value ?? null,
      place.page,
      twins.length > 1 ? `copy ${twins.indexOf(place) + 1} of ${twins.length}` : null,
    ].filter(Boolean);
    return {
      ...place,
      tell:
        parts.join(" · ") ||
        (place.subject ? `no ${place.subject.noun} chosen` : `opened ${place.opened}`),
    };
  });
}

/** The open documents with their Places, and the Places on no open document. */
export function useDeskPlaces() {
  const line = useShellLine();
  useSubjects();
  const all = line.places.map(placeOf);
  const docs: DeskDoc[] = line.allDocuments.map((doc) => ({
    key: doc.key,
    title: doc.title,
    family: doc.family,
    here: doc.here,
    revit: line.revits.find((revit) => revit.id === doc.session)?.title ?? "Revit",
    places: told(all.filter((place) => place.target === doc.key)),
  }));
  const loose = told(all.filter((place) => !docs.some((doc) => doc.key === place.target)));
  return { docs, loose, all: [...docs.flatMap((doc) => doc.places), ...loose] };
}

/** Why a tool cannot open on a document, in plain words, or null. */
export function toolRefusal(tool: string, needs: string | undefined, doc: DeskDoc) {
  if (needs === "family" && !doc.family)
    return `${tool} works on family documents; ${doc.title} is a project.`;
  if (needs === "project" && doc.family)
    return `${tool} works on projects; ${doc.title} is a family.`;
  return null;
}
