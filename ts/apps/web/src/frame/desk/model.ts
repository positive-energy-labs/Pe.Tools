import { useState } from "react";
import {
  instancesActions,
  openPlanSchema,
  type InstancesStart,
  type MachineSession,
  type DocumentKey,
  type Place,
} from "@pe/host-contracts/agent";
import { useSubjects } from "@pe/web-kernel/shell/subject";
import { previousOf, useResourceReading } from "#/host/environment-state";
import { useOpenOwner, type OpenOutcome } from "#/machine/context";
import { machineOf } from "#/machine/model";
import { modelRows, type Recents } from "#/machine/open-model";
import { custodyOf, executionRefusal, nameOf, pidOf, selectionOf } from "#/machine/session";
import { staleRefusal, useMachine } from "#/machine/use-machine";
import { routeManifest } from "@pe/host-contracts/agent/route-manifest";
import { commandTarget } from "@pe/product-catalog/actions";
import { sendOnce } from "#/work/use-command";
import { useShellLine, type ShellLine } from "../line-scope";

const unread = (reading: ReturnType<typeof useResourceReading>) =>
  reading.state === "failed" && reading.previous === undefined && reading.message;

export function useDeskReadings() {
  const machineReading = useMachine();
  const { revit, legs } = machineOf(machineReading) ?? {};
  const reading = useResourceReading<Recents>({ kind: "sdk", read: "recents" });
  const sessions = revit?.sessions ?? [];
  const recents = modelRows(sessions, previousOf(reading)?.result?.recents ?? []).filter(
    (row) => row.openIn === null,
  );
  const { revits } = useShellLine();
  const years = revit?.years ?? [];
  const idle = years.filter(
    (year) =>
      !revits.some((revit) => revit.year === String(year)) &&
      !sessions.some((session) => session.row.revitMajorYear === year),
  );
  const failures = {
    "Settings can’t connect. Check that Tools is running.": unread(machineReading),
    "Tools couldn’t check for open Revit windows.": !revit?.sessions && legs?.sessions?.error,
    "Tools couldn’t check for installed Revit years.": !revit?.years && legs?.years?.error,
    "Tools couldn’t read recent models.": unread(reading),
  };
  return { recents, sessions, idle, years, failures, refusal: staleRefusal(machineReading) };
}

const CLOUD_IDENTITY = /^cld:\/\/[^/]+\/\{[0-9a-f-]{36}\}[^/]+\/\{[0-9a-f-]{36}\}[^/]+$/i;
export const recentRefusal = (recent: { cloud: boolean; selector: string }) =>
  recent.cloud && !CLOUD_IDENTITY.test(recent.selector)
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
          !executionRefusal(row) &&
          (recent.lastYear === null || recent.lastYear === row.revitMajorYear),
      )
      .map(({ row }) => ({
        label: `Revit ${row.revitMajorYear} · ${custodyOf(row) === "observed" ? `PID ${pidOf(row)}` : nameOf(row)}`,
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

const FILE_CHOICES = [
  { value: "attached", label: "Attached", input: { detach: false } },
  { value: "detached", label: "Detached", input: { detach: true } },
];
const CLOUD_CHOICES = [
  { value: "keep", label: "Keep unsynced work", input: { unsynced: "keep" } },
  { value: "discard", label: "Discard unsynced work", input: { unsynced: "discard" } },
];

export type OpenAsk = Readonly<{
  title: string;
  source: string;
  cloud: boolean;
  into: RevitDestination;
  choice?: string;
  refused?: string;
}>;
export const choicesOf = ({ cloud, source }: OpenAsk) =>
  cloud ? CLOUD_CHOICES : /\.rvt$/i.test(source) ? FILE_CHOICES : [];

export const askOf = (
  recent: { title: string; selector: string; cloud: boolean },
  into: RevitDestination,
): OpenAsk => ({ title: recent.title, source: recent.selector, cloud: recent.cloud, into });

const openRequest = (ask: OpenAsk, choice?: string, plan?: string) =>
  instancesActions["instances.open"].input.parse({
    source: ask.source,
    into: ask.into,
    copy: false,
    ...choicesOf(ask).find(({ value }) => value === choice)?.input,
    plan,
  });

export async function readOpenPlan(ask: OpenAsk, choice?: string) {
  const key = "instances.plan-open";
  const request = openRequest(ask, choice);
  const outcome = await sendOnce(key, commandTarget(key, request), request);
  if (outcome.kind === "done") return { plan: openPlanSchema.parse(outcome.result) };
  return {
    refusal:
      outcome.kind === "failed" ? outcome.error : "Pe.Tools did not answer. Cancel and try again.",
  };
}

export function useRevitLaunch() {
  const owner = useOpenOwner();
  const [ask, setAsk] = useState<OpenAsk | null>(null);
  const [outcome, say] = useState<{
    kind: OpenOutcome["kind"] | "busy" | "error";
    label: string;
  } | null>(null);
  const run = (
    kind: "open" | "start",
    request: Readonly<Record<string, unknown>>,
    label: string,
    refused?: (reason: string) => void,
  ) => {
    say({ kind: "busy", label });
    void owner
      .control(kind, { request, refusal: null })
      .run()
      .then((result) => {
        say(result);
        if (result.kind === "refused") refused?.(result.label);
      })
      .catch((error: unknown) => say({ kind: "error", label: String(error) }));
  };
  return {
    start: (year: number) => run("start", newRevit(year), `Starting Revit ${year}…`),
    ask,
    setAsk,
    open: (asked: OpenAsk, plan: string, choice?: string) => {
      setAsk(null);
      run("open", openRequest(asked, choice, plan), "Opening document…", (refused) =>
        setAsk({ ...asked, choice, refused }),
      );
    },
    outcome,
    say,
  };
}

export type DeskPlace = Readonly<{
  id: string;
  tab: Place;
  tool: string;
  page: string | null;
  subject: { noun: string; value: string | null } | null;
  opened: string;
  unwritten: number;
  target: string | null;
  tell: string;
}>;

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
  const decl = routeManifest.find((item) => item.key === tab.route);
  return {
    id: tab.id,
    tab,
    tool: decl?.title ?? entry.name,
    page: null,
    subject: null,
    opened: clock(tab.at),
    unwritten: entry.unwritten,
    target: tab.document,
  };
}

function told(places: Omit<DeskPlace, "tell">[]): DeskPlace[] {
  return places.map((place) => {
    const twins = places
      .filter((other) => other.tool === place.tool && other.subject?.value === place.subject?.value)
      .sort((a, b) => a.tab.at.localeCompare(b.tab.at));
    const parts = [
      place.subject?.value ?? null,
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

export function toolRefusal(tool: string, needs: string | undefined, doc: DeskDoc) {
  if (needs === "family" && !doc.family)
    return `${tool} works on family documents; ${doc.title} is a project.`;
  if (needs === "project" && doc.family)
    return `${tool} works on projects; ${doc.title} is a family.`;
  return null;
}
