import { useState } from "react";
import {
  instancesActions,
  placeCarry,
  type MachineSession,
  type ThreadTab,
} from "@pe/agent-contracts";
import { subjectState, useSubjects } from "@pe/web-kernel/shell/subject";
import type { OutcomeKind } from "@pe/kit/lang/outcome";
import { useEnvironmentReading } from "#/host/environment-state";
import { previousOf } from "#/host/resource-state";
import { outcomeOf, useOpenOwner } from "#/machine/context";
import { machineOf } from "#/machine/model";
import { modelRows, type Recents } from "#/machine/open-model";
import { selectionOf } from "#/machine/session";
import { useMachine } from "#/machine/use-machine";
import { publicRoutes } from "#/route/route-discovery";
import { useShellLine, type ShellLine } from "#/shell/line-scope";
import { stagesOf } from "#/shell/places";

export function useDeskReadings() {
  const machine = machineOf(useMachine().reading);
  const { reading } = useEnvironmentReading<Recents>({ kind: "sdk", read: "recents" });
  const sessions = machine?.revit.sessions ?? [];
  const recents = modelRows(sessions, previousOf(reading)?.result?.recents ?? []).filter(
    (row) => row.openIn === null,
  );
  const { revits } = useShellLine();
  const idle = (machine?.revit.years ?? []).filter(
    (year) =>
      !revits.some((revit) => revit.year === String(year)) &&
      !sessions.some((session) => session.row.year === year),
  );
  return { recents, sessions, idle };
}

export const recentRefusal = (recent: { cloud: boolean }) =>
  recent.cloud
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

/** One open Place as the desk draws it: its tool, what tells it apart, and its document. */
export type DeskPlace = Readonly<{
  id: string;
  tab: ThreadTab;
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
  key: string;
  title: string;
  family: boolean;
  here: boolean;
  revit: string;
  places: readonly DeskPlace[];
}>;

const clock = (at: string) =>
  new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** A subject in words: the route's own label when it names one, else the raw key when it reads as
 *  a name, else what kind of thing it is. Never a GUID or a JSON key. */
function subjectWord(route: string, query: URLSearchParams, raw: string, noun: string) {
  const said = subjectState(route, Object.fromEntries(query)).label;
  if (typeof said === "string" && said) return said;
  return /[0-9a-f]{8}-|^[[{]/i.test(raw) || raw.length > 32 ? `a ${noun}` : raw;
}

function placeOf(entry: ShellLine["places"][number]): Omit<DeskPlace, "tell"> {
  const { tab } = entry;
  const query = new URL(tab.link, "http://place.invalid").searchParams;
  const decl = publicRoutes.declaration(tab.route);
  const raw = decl?.subject ? query.get(decl.subject.field) : null;
  const chosen = raw && !raw.replace(/\s/g, "").endsWith('"ids":[]}') ? raw : null;
  return {
    id: tab.id,
    tab,
    tool: decl?.name ?? entry.name,
    page: stagesOf(tab.route).find((item) => item.id === query.get("stage"))?.word ?? null,
    subject: decl?.subject
      ? {
          noun: decl.subject.noun,
          value: chosen && subjectWord(tab.route, query, chosen, decl.subject.noun),
        }
      : null,
    opened: clock(tab.at),
    unwritten: entry.unwritten,
    target: placeCarry(tab.route, tab.link).target ?? null,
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
