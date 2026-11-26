import { testAdmission, withTestHistory } from "#/shell/route-address.test-support";
import { contract } from "@pe/agent-contracts/handle";
// @vitest-environment jsdom
import { useSyncExternalStore } from "react";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, test } from "vite-plus/test";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { z } from "zod";
import { KeyScopeHost } from "@pe/kit/keys";
import { workFingerprintSchema } from "@pe/agent-contracts";
import { module as families } from "../families/route";
import { route, type ContextOf } from "@pe/web-kernel/route";
import { hostRead } from "@pe/agent-contracts/route";
import { scrollBody } from "@pe/web-kernel/route/body";
import { refusalOf } from "@pe/web-kernel/route/typed-route";
import { TypedChrome } from "#/frame/chrome";
import { mountTypedRoute } from "./typed-mount";
import type { UseSource } from "@pe/agent-contracts/route";

afterEach(cleanup);

const read = hostRead(
  contract("probe.value", {
    input: z.object({}),
    data: z.object({ rows: z.array(z.string()) }),
    uses: [],
  }),
);
const core = { ...read, args: () => ({}) };
const choices = {
  ...hostRead(
    contract("probe.choices", {
      input: z.object({}),
      data: z.object({ names: z.array(z.string()) }),
      uses: [],
    }),
  ),
  args: () => ({}),
};
type Core = ContextOf<{}, typeof core>;
/** Two panes draw the core, and both bodies throw on a missing value: neither narrows, neither falls back.
 *  The chooser names its own read, as a pane does whose control clears the core's refusal. */
const probe = route({
  key: "reading-states-probe",
  address: "/",
  name: "Probe",
  needs: "host",
  directory: families.data.directory,
  fields: {},
  core,
  reads: { choices },
  panes: {
    chooser: {
      column: "start",
      width: 320,
      title: "Chooser",
      purpose: "Choose what the core reads",
      read: choices,
      body: "scroll",
      draw: (ctx: ContextOf<{}, typeof choices>) =>
        scrollBody(`choose: ${ctx.value.value.names.join()}`),
    },
    one: {
      title: "One",
      purpose: "Draw the rows",
      body: "scroll",
      draw: (ctx: Core) => {
        // The type half of the falsifier (map slice 5): inside `draw`, `ctx.value.value` is not `undefined`.
        // tsc fails this file if `Present` loses its value, or if a second reading stops needing a narrow.
        const rows: readonly string[] = ctx.value.value.rows;
        // @ts-expect-error a second reading may be value-less: the body narrows on `"value" in`.
        void (() => ctx.read(core).value);
        return scrollBody(`one: ${rows.join()}`);
      },
    },
    two: {
      title: "Two",
      purpose: "Count the rows",
      body: "scroll",
      draw: (ctx: Core) => scrollBody(`two: ${ctx.value.value.rows.length}`),
    },
  },
});

const packet = (data: object) => ({
  key: "probe",
  generation: 0,
  version: 1,
  state: "current",
  value: {
    data,
    evaluation: JSON.stringify(data),
    inputs: "probe",
    origin: { kind: "fixture" },
    works: [],
    trace: [],
    freshness: "current",
    coverage: { requested: [], covered: [], unknown: [], refused: [] },
  },
});

/** Map slice 5: the shell draws reading, refused and not-yet-run; a body sees a present value. */
test("a refused core read explains the refusal once and gives the waiting pane its own line, and a body that throws on a missing value does not throw", async () => {
  const frames: Parameters<UseSource["open"]>[1][] = [];
  const source: UseSource = {
    kind: "use",
    open(_ctx, deliver) {
      frames.push(deliver);
      return () => {};
    },
  };
  const chooser: UseSource = {
    kind: "use",
    open(_ctx, deliver) {
      deliver({ kind: "complete", revision: 1, value: packet({ names: ["north", "south"] }) });
      return () => {};
    },
  };
  const mount = mountTypedRoute(
    probe,
    {
      admission: testAdmission,
      address: withTestHistory(),
      fixture: null,
      target: { kind: "host" },
      work: { address: null, open: null },
      custody: { current: () => true },
    },
    workFingerprintSchema.parse(`builtin-closure:${"a".repeat(64)}`),
    { sources: { "probe.value": source, "probe.choices": chooser } },
  );
  function Journey() {
    useSyncExternalStore(mount.subscribe, mount.revision, mount.revision);
    return (
      <KeyScopeHost id="reading-states">
        <TypedChrome mount={mount} />
      </KeyScopeHost>
    );
  }
  const router = createRouter({
    routeTree: createRootRoute({ component: Journey }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const view = render(<RouterProvider router={router} />);
  const all = () =>
    [...document.querySelectorAll<HTMLElement>("[data-slot='pane']")].map(
      (pane) => pane.textContent ?? "",
    );
  const panes = () => all().filter((text) => !text.includes("choose:"));
  try {
    // Reading: no value yet. Both bodies would throw here; the shell draws its own line instead.
    await waitFor(() => expect(panes()).toHaveLength(2));
    expect(mount.value().state).toBe("reading");
    const lines = document.querySelectorAll('[data-reading="reading"]');
    expect([...lines].map((line) => line.textContent)).toEqual(["Reading...", "Reading..."]);
    // Refused: one cause and one line per pane.
    await waitFor(() => expect(frames).toHaveLength(1));
    const diagnostic = "Revit task ended with 'refused' (RefusedQueueUnresponsive).";
    await act(async () => frames[0]!({ kind: "failure", error: diagnostic }));
    const refused = mount.value();
    expect(refused.state).toBe("refused");
    const reason = refusalOf(refused)!;
    expect(reason).toBe(diagnostic);
    const refusedLines = [...document.querySelectorAll('[data-reading="refused"]')];
    expect(refusedLines).toHaveLength(2);
    expect(refusedLines.filter((line) => line.textContent?.includes(reason))).toHaveLength(1);
    expect(refusedLines[0]?.querySelector('[role="alert"]')?.textContent).toBe(
      "Revit is busy and couldn’t finish this read.",
    );
    const details = refusedLines[0]?.querySelector("details");
    expect(details?.open).toBe(false);
    expect(details?.querySelector("pre")?.textContent).toBe(diagnostic);
    expect(refusedLines.filter((line) => line.textContent === "Waiting on Probe.")).toHaveLength(1);
    expect(document.body.textContent?.split(reason)).toHaveLength(2);
    for (const text of panes()) {
      expect(text).not.toMatch(/one:|two:/);
    }
    // With the core refused, the pane that names its own read still draws: its control can clear the refusal.
    expect(all().join("|"), "the chooser draws over a refused core").toContain(
      "choose: north,south",
    );
    // Present: the bodies draw, and a later refusal keeps them drawn over the stale value.
    await act(async () =>
      frames[0]!({ kind: "complete", revision: 1, value: packet({ rows: ["a", "b"] }) }),
    );
    expect(panes().join("|")).toContain("one: a,b");
    expect(panes().join("|")).toContain("two: 2");
    await act(async () => frames[0]!({ kind: "failure", error: "The model is closed" }));
    expect(mount.value().state).toBe("stale");
    expect(panes().join("|")).toContain("one: a,b");
  } finally {
    view.unmount();
    mount.dispose();
  }
}, 30_000);
