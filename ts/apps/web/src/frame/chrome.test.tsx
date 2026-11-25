import { expect, test } from "vite-plus/test";
import { module as ducts } from "@pe/duct-systems-web/route";
import { module as chat } from "#/chat/route";
import { bandStatus } from "./chrome";

type BandMount = Parameters<typeof bandStatus>[0];
type State = ReturnType<BandMount["value"]>["state"];
type Case = {
  label: string;
  pea?: boolean;
  core?: State;
  roster?: State;
  folded?: string[];
  failure?: string;
  problem?: string;
  absent?: boolean;
  readiness?: ReturnType<BandMount["readiness"]>["kind"];
  says: string | null;
};

const cases: Case[] = [
  {
    label: "Ducts has rows and the saved-work feed failed",
    roster: "ready",
    failure: "WorkFeedFailed",
    readiness: "blocked",
    says: "Ducts couldn’t load saved changes. Editing is unavailable.",
  },
  {
    label: "Ducts has no results and the saved-work feed failed",
    failure: "WorkFeedFailed",
    readiness: "blocked",
    says: "Ducts couldn’t load saved changes.",
  },
  {
    label: "one Ducts read failed, another has results on screen",
    core: "refused",
    roster: "ready",
    says: "Some information for Ducts didn’t load.",
  },
  {
    label: "the only Ducts result is folded and the other read failed",
    core: "refused",
    roster: "ready",
    folded: ["e-systems"],
    says: "Ducts couldn’t load the information it needs.",
  },
  {
    label: "Pea’s context request failed",
    pea: true,
    core: "refused",
    says: "Pea couldn’t load connection information.",
  },
  {
    label: "Ducts can still show an earlier result",
    roster: "stale",
    says: "Some information for Ducts may be out of date.",
  },
  {
    label: "Ducts has an incomplete result in a folded pane",
    roster: "stale",
    folded: ["e-systems"],
    says: "Ducts couldn’t confirm that its information is current.",
  },
  {
    label: "Pea kept connection information after a failed request",
    pea: true,
    core: "stale",
    says: "Pea’s connection information may be out of date.",
  },
  {
    label: "Ducts is updating a held result",
    roster: "refreshing",
    says: "Ducts is waiting for updated results.",
  },
  {
    label: "Pea is updating its context",
    pea: true,
    core: "refreshing",
    says: "Pea is waiting for updated connection information.",
  },
  {
    label: "Ducts is loading its first result",
    core: "reading",
    says: "Loading Ducts…",
  },
  {
    label: "Ducts is loading one result while holding another",
    core: "reading",
    roster: "ready",
    says: "Ducts is loading more information…",
  },
  {
    label: "Pea is loading its first context",
    pea: true,
    core: "reading",
    says: "Pea is loading connection information…",
  },
  {
    label: "Ducts is still opening with no visible results",
    readiness: "pending",
    says: "Opening Ducts…",
  },
  {
    label: "Ducts is still preparing with results available",
    roster: "ready",
    readiness: "pending",
    says: "Ducts is getting ready…",
  },
  { label: "the Place is inactive", readiness: "blocked", says: "Ducts is unavailable." },
  {
    label: "the saved-work feed reports no saved changes",
    absent: true,
    problem: "Work begins with the first edit",
    says: "There are no saved changes yet.",
  },
  {
    label: "the recorded view is ready without edit authority",
    problem: "needs live Revit",
    says: "Editing is unavailable in Ducts.",
  },
  { label: "all reads settled and no problem remains", core: "ready", roster: "ready", says: null },
];

test.each(cases)(
  "$label",
  ({ pea, core, roster, folded = [], failure, problem, absent, readiness, says }) => {
    const { spec } = pea ? chat : ducts;
    const page = { selected: [] } as ReturnType<BandMount["page"]["read"]>;
    const status = bandStatus(
      {
        spec,
        page: { read: () => page },
        value(read) {
          const state =
            read === spec.core ? core : read === spec.reads?.roster ? roster : undefined;
          if (state === "ready" || state === "refreshing")
            return { state, value: {}, publication: null };
          if (state === "stale")
            return { state, value: {}, publication: null, reason: "read failed" };
          if (state === "refused") return { state, publication: null, reason: "read failed" };
          return { state: state ?? "not-yet-run", publication: null };
        },
        readiness: () =>
          readiness && readiness !== "ready"
            ? { kind: readiness, reason: "detail" }
            : { kind: "ready" },
        failure: () => failure ?? null,
        problem: () => problem ?? null,
        owner: () => (absent ? { absent } : undefined),
        subjectNotice: () => null,
      },
      folded,
    );
    expect(status.says).toBe(says);
  },
);
