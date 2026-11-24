// @vitest-environment jsdom
import {
  actionReceiptSchema,
  type Machine,
  type MachineAccess,
  type MachineSession,
} from "@pe/agent-contracts";
import type { RecentDocument } from "@pe/host-contracts/pe-revit-contract";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, afterEach, describe, expect, test, vi } from "vite-plus/test";

import { runSemanticAction } from "../../../../packages/mcps/src/shared/action-client";
import { PatchBay } from "../machine/bay";
import { OpenControlsFactory } from "../machine/context";
import { OpenControls } from "../machine/kernel";
import { SessionsBody } from "../sessions/mount";
import { lifecycleRequest } from "../machine/lifecycle";
import { EMPTY_DRAFT, launchPlan, modelRows, type DocRow } from "../machine/open-model";
import { registerBuiltinContributions } from "../shell/builtin-contributions";
import {
  BACKGROUND_BOOTING,
  BAY_RECENTS,
  BAY_THREADS,
  CHECKOUT_HOT,
  MACHINE_SEEDS,
  OBSERVED_ICON,
  RECENTS,
} from "../machine/open-examples";

registerBuiltinContributions();

vi.mock("../../../../packages/mcps/src/shared/action-client", async (importOriginal) => {
  const run = vi.fn(async (key, input, _target?: unknown, _basis?: unknown) =>
    actionReceiptSchema.parse({
      id: "action-1",
      key,
      input,
      state: "succeeded",
      caller: { kind: "human", via: "local" },
      target: { kind: "host" },
      basis: null,
      steps: [],
      prepared: { state: "unprepared" },
      recovery: [],
      startedAt: "2026-10-30T00:00:00.000Z",
      effects: [{ kind: "session", session: "fixture" }],
      result: {},
    }),
  );
  return {
    ...(await importOriginal<
      typeof import("../../../../packages/mcps/src/shared/action-client")
    >()),
    readActionStatuses: vi.fn(),
    runSemanticAction: run,
    submitAction: ({ key, input, target }: { key: string; input: unknown; target: unknown }) =>
      run(key, input, target, undefined),
  };
});
vi.mock("../shell/host-read-source", async () => {
  const { MACHINE_SEEDS, BAY_RECENTS, BAY_THREADS } = await import("../machine/open-examples");
  return {
    hostReadSource: () => ({
      kind: "use",
      open: (_: unknown, deliver: (event: unknown) => void) => {
        deliver({
          kind: "complete",
          revision: 1,
          value: {
            key: "open",
            generation: 0,
            version: 1,
            state: "current",
            value: {
              data: {
                machine: (MACHINE_SEEDS["patch-bay"] as { observation: Machine }).observation,
                recents: BAY_RECENTS,
                threads: BAY_THREADS,
              },
              evaluation: "open-test",
              inputs: "open-test",
              coverage: { requested: [], covered: [], refused: [], unknown: [] },
              origin: {},
              works: [],
              trace: [],
              freshness: "current",
            },
          },
        });
      },
    }),
  };
});
HTMLElement.prototype.scrollIntoView = vi.fn();
beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  HTMLElement.prototype.scrollTo = () => {};
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const world = (MACHINE_SEEDS["patch-bay"] as { observation: Machine }).observation;
const rows = modelRows(world.revit.sessions!, BAY_RECENTS.result.recents);
const row = (title: string) => rows.find((candidate) => candidate.title === title)!.key;
const YOURS = "pid:18244";
const PEA_25 = "pea-25-schedules";

const withSessions = (sessions: MachineSession[]): Machine => ({
  ...world,
  revit: { ...world.revit, sessions },
});

describe("launch plan", () => {
  test("an absent saved year requires an explicit upgrade choice", () => {
    const plan = launchPlan({ ...EMPTY_DRAFT, doc: row("Clinic-Fitout.rvt") }, world, rows);
    expect(plan.refusal).toContain("Revit 2023 is not installed");
    expect(plan.waiting).toBeNull();
    expect(plan.launch).toBeNull();
    expect(plan.year).toBeNull();
  });

  test("a Revit older than the file refuses it, in every socket and the free one", () => {
    const yours = launchPlan(
      { ...EMPTY_DRAFT, doc: row("HCB-48.rfa"), target: YOURS },
      world,
      rows,
    );
    expect(yours.refusal).toBe(
      "HCB-48.rfa was saved in Revit 2026; Revit 2025 cannot open a newer file.",
    );
    expect(yours.launch).toBeNull();
    const free = launchPlan(
      { ...EMPTY_DRAFT, doc: row("HCB-48.rfa"), target: "new", year: 2024 },
      world,
      rows,
    );
    expect(free.refusal).toContain("Revit 2024 cannot open a newer file");
    const nowhere = launchPlan({ ...EMPTY_DRAFT, doc: row("Stadium-Concourse.rvt") }, world, rows);
    expect(nowhere.refusal).toBe(
      "Stadium-Concourse.rvt was saved in Revit 2027; the newest Revit here is 2026.",
    );
  });

  test("a socket that vanished, boots, or belongs elsewhere refuses before anything dispatches", () => {
    const gone = launchPlan(
      { ...EMPTY_DRAFT, doc: row("Clinic-Fitout.rvt"), target: "retired-session" },
      world,
      rows,
    );
    expect(gone.refusal).toContain("no longer running");
    const booting = launchPlan(
      { ...EMPTY_DRAFT, doc: row("Clinic-Fitout.rvt"), target: "pe-app-26-installed" },
      withSessions([BACKGROUND_BOOTING]),
      rows,
    );
    expect(booting.refusal).toContain("is booting; it opens nothing until it answers");
    const foreign = {
      ...CHECKOUT_HOT,
      row: {
        ...CHECKOUT_HOT.row,
        execution: {
          allowed: false,
          code: "session.no-match",
          detail: "This Revit belongs to another checkout.",
        },
      },
    };
    const refused = launchPlan(
      { ...EMPTY_DRAFT, doc: row("Clinic-Fitout.rvt"), target: "pe-app-25-main" },
      withSessions([foreign]),
      rows,
    );
    expect(refused.refusal).toContain("another checkout");
    expect(refused.launch).toBeNull();
  });

  test("lifecycle refuses an ineligible diagnostic row before creating an action", async () => {
    const session = {
      ...CHECKOUT_HOT,
      row: {
        ...CHECKOUT_HOT.row,
        execution: {
          allowed: false,
          code: "session.no-match",
          detail: "This Revit belongs to another checkout.",
        },
      },
    };
    expect(() => lifecycleRequest("stop", session, "keep")).toThrow("another checkout");
    expect(runSemanticAction).not.toHaveBeenCalled();
  });

  test("cloud identity matches region, project and model across labels", () => {
    const project = "11111111-1111-1111-1111-111111111111";
    const model = "22222222-2222-2222-2222-222222222222";
    const source = `cld://US/${project}/${model}`;
    const held = {
      ...CHECKOUT_HOT,
      documents: [{ ...CHECKOUT_HOT.documents![0]!, path: source, title: "Tower.rvt" }],
    } as MachineSession;
    const recent = {
      ...RECENTS.result.recents[0]!,
      isCloud: true,
      title: "Tower.rvt",
      region: "US",
      projectGuid: project,
      modelGuid: model,
      path: `cld://US/{${project}}OldProject/{${model}}Tower.rvt`,
    } as RecentDocument;
    expect(modelRows([held], [recent])[0]!.openIn?.session).toBe(held);
    expect(
      modelRows(
        [held],
        [recent, { ...recent, path: recent.path.replace("OldProject", "RenamedProject") }],
      ),
    ).toHaveLength(1);
    for (const different of [
      { ...recent, region: "EMEA", path: recent.path.replace("US", "EMEA") },
      {
        ...recent,
        projectGuid: "33333333-3333-3333-3333-333333333333",
        path: recent.path.replaceAll(project, "33333333-3333-3333-3333-333333333333"),
      },
      {
        ...recent,
        modelGuid: "44444444-4444-4444-4444-444444444444",
        path: recent.path.replaceAll(model, "44444444-4444-4444-4444-444444444444"),
      },
    ])
      expect(modelRows([held], [different])[0]!.openIn).toBeNull();
  });

  test("a cloud copy refuses in Open until an immutable version can be selected", () => {
    const cloud: DocRow = {
      ...rows[0]!,
      key: "cloud-version",
      selector: "cld://US/{p}/{m}Tower.rvt",
      title: "Tower",
      cloud: true,
      savedYear: 2025,
      openIn: null,
    };
    const plan = launchPlan({ ...EMPTY_DRAFT, doc: cloud.key, target: PEA_25 }, world, [cloud]);
    expect(plan.refusal).toContain("immutable APS version");
    expect(plan.launch).toBeNull();
  });
});

function Bay({
  machine = world,
  docs = rows,
  layout = "row",
}: {
  machine?: Machine;
  docs?: DocRow[];
  layout?: "row" | "stack";
}) {
  return (
    <OpenControlsFactory value={OpenControls}>
      <PatchBay
        machine={machine}
        loading={false}
        rows={docs}
        threads={BAY_THREADS}
        fixture={false}
        layout={layout}
      />
    </OpenControlsFactory>
  );
}

const BayOf = ({ machine }: { machine: Machine }) => (
  <Bay machine={machine} docs={modelRows(machine.revit.sessions!, BAY_RECENTS.result.recents)} />
);

const yoursCard = () =>
  screen.getByRole("group", { name: "Revit 2025 started from the Revit icon" });
const box = () => screen.getByRole("combobox", { name: "table query" }) as HTMLInputElement;
const typeInto = (text: string) => {
  for (let i = 1; i <= text.length; i++)
    fireEvent.change(box(), { target: { value: box().value + text[i - 1] } });
};
const chip = (label: string) => screen.getByText(label, { selector: "[data-slot='query-box'] *" });

test.each([
  [null, "Pe is finding the installed Revit versions."],
  ["years leg timed out", "The Revit version check failed. Pe is trying again."],
])("the new Revit card explains an unknown year list with error %s", (error, message) => {
  render(
    <Bay
      machine={{
        ...world,
        revit: { ...world.revit, years: null },
        legs: { ...world.legs, years: { observedAtUtc: null, attemptedAtUtc: null, error } },
      }}
    />,
  );
  expect(within(screen.getByRole("group", { name: "new Revit" })).getByText(message)).toBeTruthy();
});

test("the new Revit card reports a completed check that found no installations", () => {
  render(<Bay machine={{ ...world, revit: { ...world.revit, years: [] } }} />);
  expect(
    within(screen.getByRole("group", { name: "new Revit" })).getByText(
      "No installed Revit versions were found.",
    ),
  ).toBeTruthy();
});

test("the new Revit year picker uses the last confirmed years while Pe checks again", () => {
  render(
    <Bay
      machine={{
        ...world,
        revit: { ...world.revit, years: [2025] },
        legs: {
          ...world.legs,
          years: { observedAtUtc: "2026-11-19T00:00:00Z", attemptedAtUtc: null, error: null },
        },
      }}
    />,
  );
  const card = within(screen.getByRole("group", { name: "new Revit" }));
  expect(card.getByText(/Using Revit versions last checked/)).toBeTruthy();
  expect(card.getByRole("button", { name: "2025" }).getAttribute("aria-disabled")).toBeNull();
});

test("Open distinguishes a starting Revit from a real document-details failure", () => {
  render(
    <Bay
      machine={withSessions([
        BACKGROUND_BOOTING,
        {
          ...OBSERVED_ICON,
          holdingsLeg: { ...OBSERVED_ICON.holdingsLeg, error: "SDK read failed" },
        },
      ])}
    />,
  );
  const starting = within(screen.getByRole("group", { name: "Revit 2026 pe-app-26-installed" }));
  expect(starting.getByText("Starting")).toBeTruthy();
  expect(starting.queryByRole("button", { name: "stop" })).toBeNull();
  expect(starting.queryByText(/patch a document here/)).toBeNull();
  expect(screen.getByText("document details unavailable")).toBeTruthy();
});

test("Sessions keeps the selected session from Starting to ready and clears a removed start", () => {
  const session = "pe-app-26-installed";
  const unused = (): never => {
    throw Error("This Sessions render does not invoke a verb or edit Work");
  };
  const renderSessions = (entries: MachineSession[]) => (
    <SessionsBody
      ctx={{
        target: { kind: "host" },
        page: {
          read: () => ({
            draft: EMPTY_DRAFT,
            session,
            table: { query: "", sorts: [] },
            selected: [],
          }),
          pose: vi.fn(),
          query: vi.fn(),
          select: vi.fn(),
        },
        value: {
          state: "ready",
          value: { machine: withSessions(entries), recents: BAY_RECENTS, threads: BAY_THREADS },
          publication: null,
        },
        selection: { read: () => [], set: vi.fn() },
        read: () => ({ state: "reading" }),
        absent: () => null,
        refresh: vi.fn(),
        verb: unused,
        get cells() {
          return unused();
        },
      }}
    />
  );
  const screenState = render(renderSessions([BACKGROUND_BOOTING]));
  expect(screen.getByText("Starting")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "stop" })).toBeNull();
  expect(screen.queryByRole("link", { name: "Open a document in this session" })).toBeNull();

  screenState.rerender(
    renderSessions([{ ...CHECKOUT_HOT, row: { ...CHECKOUT_HOT.row, id: session } }]),
  );
  expect(screen.queryByText("Starting")).toBeNull();
  expect(screen.getByRole("button", { name: "stop" })).toBeTruthy();

  screenState.rerender(renderSessions([BACKGROUND_BOOTING]));
  screenState.rerender(renderSessions([]));
  expect(screen.queryByText("Starting")).toBeNull();
  expect(screen.queryByText(session)).toBeNull();
});

test("patching Clinic into your Revit 2025 by click names the upgrade and sends the consent", async () => {
  render(<Bay />);
  fireEvent.click(await screen.findByText("Clinic-Fitout.rvt"));
  fireEvent.click(within(yoursCard()).getByText("patch Clinic-Fitout.rvt here"));
  const verb = within(yoursCard()).getByRole("button", {
    name: "Open in your Revit 2025 and upgrade from 2023",
  });
  expect(verb.getAttribute("aria-disabled")).toBeNull();
  expect(document.querySelector("[data-argv]")!.textContent).toContain("--pid 18244");
  fireEvent.click(verb);
  await waitFor(() => expect(runSemanticAction).toHaveBeenCalled());
  expect(vi.mocked(runSemanticAction).mock.calls[0]!.slice(0, 4)).toEqual([
    "instances.open",
    {
      source: "C:\\Projects\\Clinic\\Clinic-Fitout.rvt",
      into: { session: { pid: 18244 } },
      detach: false,
      upgrade: true,
      links: "refuse",
    },
    { kind: "sdk-session", selection: { pid: 18244 } },
    undefined,
  ]);
});

test("the command line typed one character at a time equals the click path", async () => {
  render(<Bay />);
  await screen.findByRole("combobox", { name: "table query" });
  box().focus();
  typeInto("clinic → new 2024 ");
  const verb = screen.getByRole("button", {
    name: "Open in a new Revit 2024 and upgrade from 2023",
  });
  expect(verb.getAttribute("aria-disabled")).toBeNull();
  expect(chip("new 2024")).toBeTruthy();
  fireEvent.keyDown(box(), { key: "Enter" });
  await waitFor(() => expect(runSemanticAction).toHaveBeenCalled());
  expect(vi.mocked(runSemanticAction).mock.calls[0]![1]).toEqual({
    source: "C:\\Projects\\Clinic\\Clinic-Fitout.rvt",
    into: { start: { year: "2024", owner: "you", addins: "on" } },
    detach: false,
    upgrade: true,
    links: "refuse",
  });
});

test("Stop keeps work by default; discard is offered only for a checkout session", async () => {
  render(<Bay machine={withSessions([OBSERVED_ICON])} />);
  fireEvent.click(await screen.findByRole("button", { name: "stop" }));
  expect(screen.queryByRole("button", { name: "stop, discard edits" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "stop, keep work" }));
  await waitFor(() => expect(runSemanticAction).toHaveBeenCalled());
  const [action, input] = vi.mocked(runSemanticAction).mock.calls[0]!;
  expect(action).toBe("instances.stop");
  expect(input).toMatchObject({
    session: { selection: { pid: 2402 } },
    unsaved: "keep",
    force: false,
  });
  cleanup();
  render(<Bay machine={withSessions([CHECKOUT_HOT])} />);
  fireEvent.click(await screen.findByRole("button", { name: "stop" }));
  expect(screen.queryByRole("button", { name: "stop, discard edits" })).not.toBeNull();
});

test("a held document offers close with work kept, and discard beside it", async () => {
  render(<Bay />);
  await screen.findByRole("group", { name: "Revit 2025 started from the Revit icon" });
  fireEvent.click(within(yoursCard()).getAllByRole("button", { name: "Open details" })[0]!);
  fireEvent.click(within(yoursCard()).getAllByRole("button", { name: "close" })[0]!);
  fireEvent.click(screen.getByRole("button", { name: "close, keep work" }));
  await waitFor(() => expect(runSemanticAction).toHaveBeenCalled());
  const [action, input] = vi.mocked(runSemanticAction).mock.calls[0]!;
  expect(action).toBe("instances.close");
  expect(input).toMatchObject({
    session: { selection: { pid: 18244 } },
    document: { source: "sdk", session: { pid: 18244 }, openId: "18244-hospital" },
    unsaved: "keep",
  });
});

const accessed = (access: MachineAccess) =>
  withSessions(
    world.revit.sessions!.map((session) =>
      session.row.case === "observed-active" && session.row.process.pid === 18244
        ? {
            ...session,
            attachment: {
              ...session.attachment!,
              documents: [
                {
                  session: "bridge-18244",
                  openId: "18244-hospital",
                  title: "Hospital-MEP_kaitp.rvt",
                  fence: null,
                  address: null,
                  isFamilyDocument: false,
                  isActive: true,
                  access,
                },
              ],
            },
          }
        : session,
    ),
  );

test("thread heads alone draw no rw: the bay is not told by the heads it lists", () => {
  // BAY_THREADS target the person's Hospital-MEP, and no access says it may write.
  render(<Bay />);
  expect(
    BAY_THREADS.some((thread) => thread.head.targets.some((t) => t.request.kind === "document")),
  ).toBe(true);
  expect(screen.queryByText(/^rw(?: |$)/)).toBeNull();
  expect(screen.queryByRole("button", { name: "take back rw" })).toBeNull();
  expect(document.querySelector('[title^="Pea holds rw"]')).toBeNull();
  // A host reading that says read draws nothing either.
  cleanup();
  render(<BayOf machine={accessed({ kind: "read" })} />);
  expect(screen.queryByText(/^rw(?: |$)/)).toBeNull();
});
