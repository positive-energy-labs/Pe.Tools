import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { workFingerprintSchema } from "@pe/agent-contracts";
import { contract } from "@pe/agent-contracts/handle";
import { hostRead } from "@pe/agent-contracts/route";
import { route, scrollBody } from "@pe/web-kernel/route";
import { module as chat } from "#/chat/route";
import { placeInput, testAddress } from "#/shell/route-address.test-support";
import { mountTypedRoute } from "#/shell/typed-mount";
import { bandStatus } from "./chrome";

const probeRead = (key: string) => ({
  ...hostRead(contract(key, { input: z.object({}), data: z.object({}), uses: [] })),
  args: () => ({}),
});
const coreRead = probeRead("probe.core");
const rosterRead = probeRead("probe.roster");
const probe = route({
  key: "status-probe",
  name: "Probe",
  needs: "host",
  directory: chat.spec.directory,
  fields: {},
  core: coreRead,
  reads: { roster: rosterRead },
  panes: {
    summary: {
      title: "Summary",
      purpose: "Read the summary",
      body: "scroll",
      read: coreRead,
      draw: () => scrollBody(null),
    },
    results: {
      column: "start",
      width: 320,
      title: "Results",
      purpose: "Read results",
      body: "scroll",
      read: rosterRead,
      draw: () => scrollBody(null),
    },
  },
});
const fingerprint = workFingerprintSchema.parse("builtin-closure:" + "a".repeat(64));

type BandMount = Parameters<typeof bandStatus>[0];
type State = ReturnType<BandMount["value"]>["state"];
type Case = {
  label: string;
  pea?: boolean;
  core?: State;
  roster?: State;
  folded?: string[];
  failure?: string;
  detail?: string;
  problem?: string;
  absent?: boolean;
  readiness?: ReturnType<BandMount["readiness"]>["kind"];
  says: string | null;
};

const cases: Case[] = [
  {
    label: "Probe has rows and the saved-work feed failed",
    roster: "ready",
    failure: "WorkFeedFailed",
    readiness: "blocked",
    says: null,
  },
  {
    label: "Probe has no results and the saved-work feed failed",
    failure: "WorkFeedFailed",
    readiness: "blocked",
    says: null,
  },
  {
    label: "one Probe read failed, another has results on screen",
    core: "refused",
    roster: "ready",
    says: null,
  },
  {
    label: "the core pane is folded and the roster remains available",
    core: "refused",
    roster: "ready",
    folded: ["summary"],
    says: "Some information for Probe didn’t load.",
    detail: "read failed",
  },
  {
    label: "the core pane and every result are folded",
    core: "refused",
    roster: "ready",
    folded: ["summary", "results"],
    says: "Probe couldn’t load the information it needs.",
    detail: "read failed",
  },
  {
    label: "the core pane is folded when saved Work fails",
    roster: "ready",
    folded: ["summary"],
    failure: "WorkFeedFailed",
    readiness: "blocked",
    says: "Probe couldn’t load saved changes. Editing is unavailable.",
    detail: "WorkFeedFailed",
  },
  {
    label: "Pea’s context request failed",
    pea: true,
    core: "refused",
    says: null,
  },
  {
    label: "Pea’s context request failed with both panes folded",
    pea: true,
    core: "refused",
    folded: ["threads", "chat"],
    says: "Pea couldn’t load connection information.",
    detail: "read failed",
  },
  {
    label: "Probe can still show an earlier result",
    roster: "stale",
    says: "Some information for Probe may be out of date.",
  },
  {
    label: "Probe has an incomplete result in a folded pane",
    roster: "stale",
    folded: ["results"],
    says: "Probe couldn’t confirm that its information is current.",
  },
  {
    label: "Pea kept connection information after a failed request",
    pea: true,
    core: "stale",
    says: "Pea’s connection information may be out of date.",
  },
  {
    label: "Probe is updating a held result",
    roster: "refreshing",
    says: "Probe is waiting for updated results.",
  },
  {
    label: "Pea is updating its context",
    pea: true,
    core: "refreshing",
    says: "Pea is waiting for updated connection information.",
  },
  {
    label: "Probe is loading its first result",
    core: "reading",
    says: "Loading Probe…",
  },
  {
    label: "Probe is loading one result while holding another",
    core: "reading",
    roster: "ready",
    says: "Probe is loading more information…",
  },
  {
    label: "Pea is loading its first context",
    pea: true,
    core: "reading",
    says: "Pea is loading connection information…",
  },
  {
    label: "Probe is still opening with no visible results",
    readiness: "pending",
    says: "Opening Probe…",
  },
  {
    label: "Probe is still preparing with results available",
    roster: "ready",
    readiness: "pending",
    says: "Probe is getting ready…",
  },
  { label: "the Place is inactive", readiness: "blocked", says: "Probe is unavailable." },
  {
    label: "the saved-work feed reports no saved changes",
    absent: true,
    problem: "Work begins with the first edit",
    says: "There are no saved changes yet.",
  },
  {
    label: "the recorded view is ready without edit authority",
    problem: "needs live Revit",
    says: "Editing is unavailable in Probe.",
  },
  { label: "all reads settled and no problem remains", core: "ready", roster: "ready", says: null },
];

test.each(cases)(
  "$label",
  ({ pea, core, roster, folded = [], failure, problem, absent, readiness, says, detail }) => {
    const { spec } = pea ? chat : probe;
    const mount = mountTypedRoute(
      probe,
      placeInput(testAddress({}), { target: null }),
      fingerprint,
    );
    const page = mount.page.read();
    mount.dispose();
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
    if (detail) expect(status.detail).toContain(detail);
    if (!says) expect(status.detail).toBeNull();
  },
);
