import { testAdmission, withTestHistory } from "#/shell/route-address.test-support";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../../packages/agent-contracts/tests/document-fixture.ts";
import { fixtureTimeline } from "../shell/fixture-work-door";
import { timelineReceipts } from "../../../host/src/reads/work-timeline";
import { refusalOf, valueOf } from "@pe/web-kernel/route/typed-route";
import { elementSubject } from "@pe/ducts-domain/work-subject";
import { host as placesHost, seedPlaces, shellTestPorts } from "#/shell/kernel-places.test-support";
import { OpenOwnerContext } from "#/machine/context";
import { inertOpenOwner } from "#/machine/open-owner.test-support";
// @vitest-environment jsdom
import { stableFanKey } from "@pe/ducts-web/calc/model";
import { useState, useSyncExternalStore } from "react";
import { mounted } from "../shell/mounted-journey.test-support";
import { createPortal } from "react-dom";
import {
  act,
  cleanup,
  fireEvent,
  render as renderView,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StandaloneBand } from "../shell/band.test-support";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { route, scrollBody } from "@pe/web-kernel/route/typed-route";
import { module as fans } from "@pe/fans-web/route";
import { module as ducts } from "@pe/duct-systems-web/route";
import { createMemoryEntryHistory } from "#/shell/router-entry-history";
import { admittedRouterAddress } from "#/shell/typed-address";
import { ShellKernelRoot as KernelRoot } from "../shell/kernel-root";
import { TypedShell } from "../shell/typed-shell";
import { TypedChrome } from "#/frame/chrome";
import * as mounts from "../shell/typed-mount";
import { planned } from "../shell/typed-mount";
import {
  familiesRouteState,
  address,
  workFingerprintSchema,
  type WorkJournalDoor,
} from "@pe/agent-contracts";
import { ReviewSurface } from "../shell/review-surface";
import { RouteVisibility } from "@pe/web-kernel/route/activity";

import { createWorkFeedClient } from "../shell/work-feed-client";
import type { UseSource } from "@pe/agent-contracts/route";
import { KeyScopeHost } from "@pe/kit/keys";
import { module as families } from "../families/route";

import { createPeClient } from "@pe/agent-contracts/pe-api";
import { routeInput } from "./host";
import userEvent from "@testing-library/user-event";
import { createServer } from "node:http";
import { RecordedPoints } from "../shell/history-rail";
import { historySnapshotSchema } from "../shell/history";
import { ref, path } from "../../../host/tests/host-read-graph.test-support";
import { publicationSource } from "../host/publication-source";
import { hostEventSource } from "../host/event-source.test-support";
import { routeRegistry } from "./registry";
import { hostRead } from "@pe/agent-contracts/route";
import { contract } from "@pe/agent-contracts/handle";
import { z } from "zod";

const render = (node: import("react").ReactNode) => renderView(node, { wrapper: StandaloneBand });
/** Families mounted on a document with one loaded family; `hold` keeps its catalogue read open. */
const familiesJourney = (options: { hold?: Promise<void>; start?: boolean } = {}) =>
  mounted(
    families,
    ["families.view"],
    async (key) => {
      if (key !== "revit.catalog.loaded-families") throw Error(`Unexpected native read ${key}`);
      await options.hold;
      return {
        summary: {
          totalFamilies: 1,
          placedFamilies: 0,
          unplacedFamilies: 1,
          totalTypes: 1,
          totalPlacedInstances: 0,
          truncated: false,
        },
        families: [
          {
            familyId: 1,
            familyUniqueId: "air-tag",
            familyName: "Air Terminal Tag",
            categoryName: "Air Terminal Tags",
            typeCount: 1,
            placedInstanceCount: 0,
            types: [{ typeName: "Standard" }],
          },
        ],
        issues: [],
      };
    },
    options,
  );

test("S6 the route publishes its roster while a declared alone image is held", async () => {
  const read = (key: string) => ({
    ...hostRead(
      contract(key, {
        input: z.object({}),
        data: z.string(),
        uses: [],
        load: { alone: true },
      }),
    ),
    args: () => ({}),
  });
  const roster = read("probe.roster");
  const image = read("probe.image");
  const module = route({
    key: "s6-plans",
    name: "Test plans",
    focus: null,
    directory: families.spec.directory,
    fields: {},
    core: roster,
    reads: { image },
    panes: {
      main: {
        title: "Plans",
        purpose: "Show available plans",
        body: "scroll",
        draw: () => scrollBody(null),
      },
    },
  });
  const packet = (data: string) => ({
    key: data,
    version: 1,
    generation: 0,
    state: "current",
    value: {
      data,
      evaluation: data,
      inputs: data,
      coverage: {
        requested: [],
        unknown: [],
        covered: [],
        refused: [],
      },
      trace: [],
      works: [],
      origin: {},
      freshness: "current",
    },
  });
  let deliverImage!: Parameters<UseSource["open"]>[1];
  const mount = mounts.mountTypedRoute(
    module,
    {
      admission: testAdmission,
      target: { kind: "document", ref, key: fixtureDocumentKey(path), fence: fixtureFence(ref) },
      fixture: null,
      work: { address: path, open: ref },
      address: withTestHistory(),
      custody: { current: () => true },
    },
    workFingerprintSchema.parse(`builtin-closure:${"a".repeat(64)}`),
    {
      timeline: fixtureTimeline(),
      readings: { subscribe: () => () => {} },
      sources: {
        [roster.key]: {
          kind: "use",
          open(_context, deliver) {
            deliver({ kind: "complete", value: packet("Level 1"), revision: 1 });
          },
        },
        [image.key]: {
          kind: "use",
          open(_context, deliver) {
            deliverImage = deliver;
          },
        },
      },
    },
  );
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => <TypedChrome mount={mount} />,
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const view = render(<RouterProvider router={router} />);
  try {
    expect(valueOf(mount.value())).toBe("Level 1");
    expect(mount.readiness().kind).toBe("ready");
    let settled = false;
    const waiting = mount.whenReady().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    act(() =>
      deliverImage({
        kind: "queue-holder",
        holder: { requestId: "A", operationKey: "export", label: "Exporting plan image" },
      }),
    );
    expect(await screen.findAllByText("Exporting plan image")).toHaveLength(1);
    expect(valueOf(mount.value())).toBe("Level 1");
    act(() => deliverImage({ kind: "queue-holder", holder: null }));
    expect(screen.queryByText("Exporting plan image")).toBeNull();
    act(() => deliverImage({ kind: "complete", value: packet("Plan image"), revision: 1 }));
    await waiting;
  } finally {
    view.unmount();
    mount.dispose();
  }
});

test("JZ Families History offers published values and marks ambiguous publications Unavailable", async () => {
  const browserHref = window.location.href;
  window.history.replaceState({}, "", "/families");
  const j = await familiesJourney();
  await j.ready();
  const fetchHttp = globalThis.fetch;
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const response = await j.host.request(
        new Request(`http://host${req.url}`, {
          method: req.method,
          headers: req.headers as Record<string, string>,
          ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
        }),
      );
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      res.writeHead(500);
      res.end(String(error));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const request = (url: string, init?: RequestInit) => fetchHttp(new URL(url, base), init);
  vi.stubGlobal("fetch", request);
  const pose = {
    instance: "families:history-journey",
    route: "families",
    page: {},
    href: "/families",
  };
  const publish = async (subscription: string) => {
    j.host.holdPublication(subscription);
    const response = await request("/pe/reads/value", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pe-history-page": encodeURIComponent(JSON.stringify(pose)),
      },
      body: JSON.stringify({
        read: "families.view",
        args: { target: ref, readId: "" },
        subscription,
        generation: 1,
      }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    return response.json();
  };
  const mountsToClose: mounts.TypedMount[] = [];
  const { Stream, streams, fetch: streamFetch } = hostEventSource(j.host.request);
  vi.stubGlobal("fetch", streamFetch);
  vi.stubGlobal("EventSource", Stream);
  const workListeners = new Set<(state: any) => void>();
  const refreshWork = async () => {
    const response = await createPeClient(base, request).response("work.get", {
      params: { route: "families" },
      query: { target: path },
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const state = await response.json();
    for (const deliver of workListeners)
      deliver({
        kind: "ready",
        snapshot: { handle: state.handle, revision: state.revision, value: state.doc },
        history: { acks: [], from: state.revision + 1 },
      });
  };
  const writeScope = async () => {
    const state = await j.host.workspace.viewUncaptured(j.key, "families");
    const doc = familiesRouteState.schema.parse(state!.doc);
    const categoryNames = doc.scope.edit?.value.categoryNames.length ? [] : ["Air Terminal Tags"];
    const response = await createPeClient(base, request).response("work.apply", {
      params: { route: "families" },
      query: { target: path },
      body: {
        kind: "apply",
        press: crypto.randomUUID(),
        expectedRevision: state!.revision,
        patches: [
          {
            path: ["scope", "edit"],
            value: { value: { categoryNames, familyNames: [], placementScope: "AllLoaded" } },
          },
        ],
      },
    });
    const result = await response.json();
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    await refreshWork();
    return categoryNames;
  };
  try {
    await j.ready();
    const address = withTestHistory();
    const lifecyclePose = { ...pose, instance: "families:hide-show" };
    const requests: { subscription: string; generation: number; release: boolean }[] = [];
    const source = publicationSource({
      async read(ctx, publication, release) {
        const response = await request("/pe/reads/value", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-pe-history-page": encodeURIComponent(JSON.stringify(ctx.historyPose)),
          },
          body: JSON.stringify({
            read: "families.view",
            args: { target: ref, ...(ctx.args as object) },
            ...publication,
            release,
          }),
        });
        expect(response.status, await response.clone().text()).toBe(200);
        requests.push({ ...publication, release });
        return response.json();
      },
    });
    const feed = createWorkFeedClient(
      { subscribe: () => () => {}, dirty() {} },
      {
        write: (key, write) =>
          j.host.workspace.write(
            key,
            key.route,
            { kind: "human", via: "local" },
            write,
            async () => [],
          ),
        submit() {
          throw Error("This lifecycle journey writes through HTTP");
        },
      },
    );
    // Work observations come from HTTP inspection; publication invalidations use host SSE above.
    const work: WorkJournalDoor = {
      ...feed,
      open: () => ({
        subscribe(deliver) {
          workListeners.add(deliver);
          void refreshWork();
          return () => {
            workListeners.delete(deliver);
          };
        },
      }),
    };
    const live = mounts.mountTypedRoute(
      families,
      {
        admission: testAdmission,
        address,
        fixture: null,
        publicationInstance: lifecyclePose.instance,
        target: { kind: "document", ref, key: fixtureDocumentKey(path), fence: fixtureFence(ref) },
        work: { address: path, open: ref },
        custody: { current: () => true },
      },
      routeRegistry.families!.fingerprint,
      { work, sources: { "families.view": source } },
    );
    mountsToClose.push(live);
    const firstStop = live.subscribe(() => {});
    await waitFor(() => expect(live.value().state === "ready").toBe(true));
    const earlier = await j.host.history("", { kind: "captured", document: path });
    const originalBinding = earlier.history.publications.find(
      (b: any) => b.instance === lifecyclePose.instance,
    );
    await waitFor(() => expect(streams.size).toBeGreaterThan(0));
    firstStop();
    live.release();
    await waitFor(() => expect(requests.filter((r) => r.release)).toHaveLength(1));
    live.subscribe(() => {});
    await waitFor(() => expect(live.value().state === "ready").toBe(true));
    await waitFor(() =>
      expect(new Set(requests.filter((r) => !r.release).map((r) => r.subscription)).size).toBe(2),
    );
    await writeScope();
    // A point records what the host has published, including a Value awaiting refresh after a write.
    // No Revit: the write receipt boundary asks History to snapshot the open subscriptions.
    j.host.reads.history!.afterWrite(ref, "lifecycle-write");
    const afterShow = await j.host.history(`?document=${encodeURIComponent(path)}`);
    const reopened = afterShow.points.find((p: any) => p.reason.receipt === "lifecycle-write");
    const bindings = reopened.history.publications.filter(
      (b: any) => b.instance === lifecyclePose.instance,
    );
    expect(
      bindings,
      "hide/show must retire the first subscription before a later point",
    ).toHaveLength(1);
    expect(bindings[0].subscription).not.toBe(originalBinding.subscription);
    expect(
      afterShow.unavailable.some(
        (item: any) => item.point === reopened.id && item.instance === lifecyclePose.instance,
      ),
    ).toBe(false);
    const old = await j.host.history(`?at=${earlier.id}`);
    expect(
      old.point.history.publications.find((b: any) => b.instance === lifecyclePose.instance),
    ).toEqual(originalBinding);
    live.release();
    await waitFor(() => expect(requests.filter((r) => r.release)).toHaveLength(2));
    const first = await publish("first");
    const good = await j.host.history("", { kind: "captured", document: path });
    await writeScope();
    const second = await publish("second");
    expect(second.version).not.toBe(first.version);
    // No Revit: inject the native completion notification at the host's receipt boundary.
    j.host.reads.history!.afterWrite(ref, "history-journey-write");
    const listed = await j.host.history(`?document=${encodeURIComponent(path)}`);
    const bad = listed.points.find(
      (point: any) => point.reason.receipt === "history-journey-write",
    );
    expect(bad).toBeTruthy();
    expect(
      bad.history.publications.filter((binding: any) => binding.instance === pose.instance),
    ).toHaveLength(2);
    render(
      <RecordedPoints
        document={fixtureDocumentKey(path)}
        route="families"
        address={address}
        compare={false}
      />,
    );
    const badRow = await waitFor(() => {
      const link = document.querySelector(`[data-point="${bad.id}:${pose.instance}"]`);
      expect(link).not.toBeNull();
      return link!;
    });
    expect(badRow.getAttribute("href")).toBeNull();
    expect(badRow.getAttribute("aria-disabled")).toBe("true");
    expect(badRow.closest("[data-key]")!.textContent).toContain(
      "Unavailable: Ambiguous pane at this point",
    );
    // Every enabled menu entry is opened through the host's HTTP replay door and typed mount.
    const available = listed.points.flatMap((point: any) =>
      point.history.poses
        .filter(
          (pose: any) =>
            pose.route === "families" &&
            !listed.unavailable.some(
              (item: any) => item.point === point.id && item.instance === pose.instance,
            ),
        )
        .map((pose: any) => ({ point, pose })),
    );
    expect(available.map(({ point }: any) => point.id)).toContain(good.id);
    for (const { point, pose: recordedPose } of available) {
      cleanup();
      render(
        <RecordedPoints
          document={fixtureDocumentKey(path)}
          route="families"
          address={address}
          compare={false}
        />,
      );
      const option = await waitFor(() => {
        const link = document.querySelector<HTMLAnchorElement>(
          `[data-point="${point.id}:${recordedPose.instance}"]`,
        );
        expect(link?.getAttribute("href")).toBeTruthy();
        return link!;
      });
      const picked = option.getAttribute("href")!;
      expect(new URL(picked, base).searchParams.get("atInstance")).toBe(recordedPose.instance);
      cleanup();
      const opened = await request(
        `/pe/history?at=${new URL(picked, base).searchParams.get("at")}`,
      );
      const history = historySnapshotSchema.parse(await opened.json());
      const source: UseSource = {
        kind: "use",
        open(ctx, deliver) {
          void request("/pe/reads/value", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-pe-history-point": history.point.id,
              "x-pe-history-page": encodeURIComponent(JSON.stringify(recordedPose)),
            },
            body: JSON.stringify({
              read: "families.view",
              args: { target: ref, ...(ctx.args as object) },
              subscription: "replay",
              generation: 1,
            }),
          }).then(async (response) => {
            expect(response.status, await response.clone().text()).toBe(200);
            deliver({ kind: "complete", value: await response.json(), revision: 1 });
          });
          return () => {};
        },
      };
      const mounted = mounts.mountTypedRoute(
        families,
        {
          admission: testAdmission,
          address,
          fixture: null,
          history,
          publicationInstance: recordedPose.instance,
          readOnly: true,
          target: {
            kind: "document",
            ref,
            key: fixtureDocumentKey(path),
            fence: fixtureFence(ref),
          },
          work: { address: path, open: ref },
          custody: { current: () => true },
          recordedPage: recordedPose.page,
        },
        workFingerprintSchema.parse(`builtin-closure:${"a".repeat(64)}`),
        { sources: { "families.view": source } },
      );
      mountsToClose.push(mounted);
      function Recorded() {
        useSyncExternalStore(mounted.subscribe, mounted.revision, mounted.revision);
        return <TypedChrome mount={mounted} />;
      }
      const router = createRouter({
        routeTree: createRootRoute({ component: Recorded }),
        history: createMemoryHistory({ initialEntries: [picked] }),
      });
      render(<RouterProvider router={router} />);
      expect(await screen.findByRole("option", { name: "Air Terminal Tags" })).toBeTruthy();
      const binding = point.history.publications.find(
        (b: any) => b.instance === recordedPose.instance && b.read === "families.view",
      );
      expect(mounted.value().publication!.evaluation).toBe(binding.evaluation);
      if (recordedPose.instance === pose.instance)
        expect(valueOf(mounted.value())).toEqual(first.value.data);
    }
  } finally {
    cleanup();
    for (const mounted of mountsToClose) mounted.dispose();
    for (const stream of streams) stream.close();
    vi.unstubAllGlobals();
    window.history.replaceState({}, "", browserHref);
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await j.close();
  }
}, 60000);

test("JZ numeric cells refuse bounds and fractional integers without changing Work, then commit exactly", async () => {
  const { NumberCell } = await import("@pe/kit/table/cells");
  const f = await createWitness(closes);
  // Velocity limit supply is /ducts design data (ruling 2026-11-10): its sheet draws on the /ducts mount.
  const ducts = f.owner.native;
  await waitFor(() => expect(ducts.work()).not.toBeNull());
  function Journey() {
    useSyncExternalStore(ducts.subscribe, ducts.revision, ducts.revision);
    const [people, setPeople] = useState(3);
    const [bounded, setBounded] = useState(1);
    return (
      <>
        {f.owner.read("design") as import("react").ReactNode}
        <section aria-label="Takeoff occupants">
          <NumberCell value={people} digits={0} integer onCommit={setPeople} />
          <output aria-label="Committed occupants">{people}</output>
        </section>
        <section aria-label="Bounded number">
          <NumberCell value={bounded} max={10} onCommit={setBounded} />
          <output aria-label="Committed bounded value">{bounded}</output>
        </section>
      </>
    );
  }
  const router = createRouter({
    routeTree: createRootRoute({ component: Journey }),
    history: createMemoryHistory({ initialEntries: ["/duct-systems"] }),
  });
  const user = userEvent.setup();
  render(<RouterProvider router={router} />);
  const friction = await screen.findByRole("textbox", { name: "Velocity limit supply" });
  const before = structuredClone(f.saved.get("duct-systems"));
  const revision = ducts.work()!.revision;
  await user.click(friction);
  await user.keyboard("{Control>}a{/Control}-0.1{Enter}");
  await waitFor(() =>
    expect(friction.closest(".dl-cell")?.getAttribute("aria-busy")).not.toBe("true"),
  );
  expect.soft(f.saved.get("duct-systems")).toEqual(before);
  expect.soft(ducts.work()!.revision).toBe(revision);
  expect.soft(friction.closest("[data-sheet-cell]")?.textContent).toContain("at least 0");
  await user.click(screen.getByRole("textbox", { name: "Velocity limit supply" }));
  await user.keyboard("{Control>}a{/Control}0.123456789{Enter}");
  await waitFor(() => expect(ducts.owner()?.doc.velocitySupplyFpm?.edit).toBeDefined());
  expect.soft(ducts.owner()?.doc.velocitySupplyFpm?.edit?.value).toBe(0.123456789);
  expect
    .soft(
      (
        f.saved.get("duct-systems") as {
          doc: { velocitySupplyFpm?: { edit?: { value: number } } };
        }
      ).doc.velocitySupplyFpm?.edit?.value,
    )
    .toBe(0.123456789);
  const occupants = within(screen.getByRole("region", { name: "Takeoff occupants" }));
  await user.click(occupants.getByRole("textbox"));
  await user.keyboard("{Control>}a{/Control}2.7{Enter}");
  expect.soft(occupants.getByLabelText("Committed occupants").textContent).toBe("3");
  expect.soft(occupants.queryByText(/whole number/)).not.toBeNull();
  await user.click(occupants.getByRole("textbox"));
  await user.keyboard("{Control>}a{/Control}7{Enter}");
  expect.soft(occupants.getByLabelText("Committed occupants").textContent).toBe("7");
  const bounded = within(screen.getByRole("region", { name: "Bounded number" }));
  await user.click(bounded.getByRole("textbox"));
  await user.keyboard("{Control>}a{/Control}11{Enter}");
  expect.soft(bounded.getByLabelText("Committed bounded value").textContent).toBe("1");
  expect.soft(bounded.queryByText(/at most 10/)).not.toBeNull();
  await user.click(bounded.getByRole("textbox"));
  await user.keyboard("{Control>}a{/Control}0.987654321{Enter}");
  expect.soft(bounded.getByLabelText("Committed bounded value").textContent).toBe("0.987654321");
});

test("JZ DuctLoss numeric drafts refuse negatives without changing the URL and recover by keyboard", async () => {
  const { module: ductLoss } = await import("@pe/ducts-web/duct-loss/route");
  const { InputsBody } = await import("@pe/ducts-web/duct-loss/panes");
  const { solve } = await import("@pe/ducts-domain/duct-loss-math");
  let search = new URLSearchParams({ cfm: "0", length: "100" });
  const mount = mounts.mountTypedRoute(
    ductLoss,
    {
      admission: testAdmission,
      address: withTestHistory({
        read: () => new URLSearchParams(search),
        write: (next) => {
          search = new URLSearchParams(next);
        },
        subscribe: () => () => {},
      }),
      fixture: null,
      target: { kind: "host" },
      work: { address: null, open: null },
      custody: { current: () => true },
    },
    workFingerprintSchema.parse(`builtin-closure:${"a".repeat(64)}`),
    {
      work: createWorkFeedClient(
        { subscribe: () => () => {}, dirty() {} },
        {
          write: async () => {
            throw Error("Calculator must not write Work");
          },
          submit: async () => {
            throw Error("Calculator must not run native commands");
          },
        },
      ),
      // Only the host reading is a fixture; the page, address codec and input events are production.
      sources: {
        "duct-loss.result": {
          kind: "use",
          open(_ctx, deliver) {
            deliver({
              kind: "complete",
              value: {
                key: "numeric-entry",
                generation: 1,
                version: 1,
                state: "current",
                value: {
                  data: {
                    result: solve({
                      shape: "round",
                      a: 12,
                      b: 8,
                      cfm: 0,
                      length: 100,
                      roughness: 0.0003,
                      density: 0.075,
                    }),
                    error: null,
                  },
                  evaluation: "numeric-entry",
                  inputs: "numeric-entry",
                  coverage: { requested: [], covered: [], unknown: [], refused: [] },
                  origin: { kind: "fixture" },
                  works: [],
                  trace: [],
                  freshness: "current",
                },
              },
              revision: 1,
            });
            return () => {};
          },
        },
      },
    },
  );
  function Journey() {
    useSyncExternalStore(mount.subscribe, mount.revision, mount.revision);
    return mount.draw("inputs", (ctx) => (
      <InputsBody ctx={ctx as never} />
    )) as import("react").ReactNode;
  }
  const user = userEvent.setup();
  try {
    render(<Journey />);
    const airflow = screen.getByLabelText(/airflow/) as HTMLInputElement;
    for (const [input, key, prior] of [
      [airflow, "cfm", "0"],
      [screen.getByLabelText(/length/), "length", "100"],
    ] as const) {
      await user.click(input);
      await user.keyboard("{Control>}a{/Control}-");
      expect.soft((input as HTMLInputElement).value).toBe("-");
      expect.soft(search.get(key)).toBe(prior);
      await user.keyboard("1{Enter}");
      expect.soft(search.get(key)).toBe(prior);
      expect.soft(screen.queryByRole("alert")?.textContent).toContain("at least 0");
      expect.soft((input as HTMLInputElement).value).toBe("-1");
      expect.soft(input.getAttribute("aria-invalid")).toBe("true");
      await user.keyboard("{Control>}a{/Control}-{Backspace}5{Enter}");
      expect.soft((input as HTMLInputElement).value).toBe("5");
      expect.soft(search.get(key)).toBe("5");
    }
    await user.click(airflow);
    await user.keyboard("{Control>}a{/Control}01");
    expect(airflow.value).toBe("01");
    await user.tab();
    expect(airflow.value).toBe("1");
    expect(search.get("cfm")).toBe("1");
    for (const draft of ["", ".", "1."]) {
      await user.click(airflow);
      await user.keyboard("{Control>}a{/Control}{Backspace}");
      if (draft) await user.keyboard(draft);
      expect(airflow.value).toBe(draft);
      expect(search.get("cfm")).toBe("1");
      await user.keyboard("{Enter}");
      if (draft !== "1.") expect(screen.getByRole("alert").textContent).toContain("Enter a number");
    }
    await user.click(airflow);
    await user.keyboard("{Control>}a{/Control}0{Enter}");
    expect(search.get("cfm")).toBe("0");
    const diameter = screen.getByLabelText(/^diameter/, { selector: "input" }) as HTMLInputElement;
    await user.click(diameter);
    await user.keyboard("{Control>}a{/Control}0{Enter}");
    expect(screen.getByRole("alert").textContent).toContain("greater than 0");
    expect(mount.page.read().a).toBe(12);
  } finally {
    cleanup();
    mount.dispose();
  }
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test("JZ Fans undo after apply: public write journey leaves an honest toolbar refusal", async () => {
  const { nativeFixture } = await import("../../../host/tests/fans/fans-work-fixture.ts");
  const { closedFan, recordedTables } = await import("@pe/fans-host/tests/closed-fan.fixture");
  const { observeResources } = await import("@pe/runtime");
  const { TimelineButtons } = await import("../shell/situation-band");
  const { withInvocationContext } = await import("@pe/runtime/context");
  const { peRouteUrl } = await import("@pe/agent-contracts/pe-api");
  // The write is minted only from a complete claim, so the journey's fan is the closed fixture fan (unit 100, terminal 3).
  const closed = closedFan(100),
    tables = recordedTables();
  const f = await nativeFixture(
    "real",
    (_key, input) => closedFan(100, { requiredEsp: input.slots?.requiredEsp }),
    null,
    { native: (key) => (key === "ducts.tables" ? tables : undefined) },
  );
  const human = { kind: "human" as const, via: "local" as const };
  const stage = async (route: string, patches: unknown[], label: string) => {
    const response = await withInvocationContext({ caller: human }, () =>
      f.api.fetch(
        new Request(
          peRouteUrl("work.apply", routeInput(route, { ...f.key, route }), "http://fixture"),
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              kind: "apply",
              expectedRevision: 0,
              press: crypto.randomUUID(),
              label,
              patches,
            }),
          },
        ),
      ),
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await response.json();
    expect(body.ok, JSON.stringify(body)).toBe(true);
    return body;
  };
  const read = observeResources(f.saved, undefined, f.observeHostResource);
  const connected = createWorkFeedClient(
    { subscribe: read, dirty() {} },
    {
      write: (key, write) =>
        f.saved.write(key, key.route, { kind: "human", via: "local" }, write, async () => []),
      submit: async (command) => {
        const response = await f.post("/actions", command);
        expect(response.ok, await response.clone().text()).toBe(true);
        return f.journal.wait(command.id);
      },
    },
  );
  const work: WorkJournalDoor = {
    ...connected,
    open: (scope) => ({
      subscribe(deliver) {
        return f.saved.observeFeed(
          scope.key,
          (state: any) =>
            deliver(
              state
                ? {
                    kind: "ready",
                    history: state.history,
                    snapshot: { handle: state.handle, revision: state.revision, value: state.doc },
                  }
                : { kind: "absent" },
            ),
          (ack) => deliver({ kind: "ack", ack }),
          (error) => {
            throw error;
          },
        );
      },
    }),
  };
  const mount = mounts.mountTypedRoute(
    fans,
    {
      admission: testAdmission,
      target: f.target,
      fixture: null,
      work: { address: null, open: f.target.ref },
      address: withTestHistory(),
      custody: { current: () => true },
    },
    routeRegistry.fans!.fingerprint,
    {
      work,
      timeline: fixtureTimeline(
        f.saved,
        () => timelineReceipts(f.journal),
        (changed) => f.journal.subscribe({ kinds: ["action"] }, changed),
      ),
      sources: {
        "fans.calc": {
          kind: "use",
          async open(ctx, deliver) {
            const packet = await fans.spec.core?.source.provide?.("scene", ctx.args);
            if (!packet) throw Error("Missing current Fans fixture");
            deliver({ kind: "complete", revision: 1, value: packet });
            return () => {};
          },
        },
      },
    },
  );
  const view = render(<TimelineButtons owner={mount} />);
  try {
    const staged = await stage(
      "fans",
      [
        {
          path: ["writeIntent", "edit"],
          value: { value: { walk: { unitId: 100, portIndex: 0 } } },
        },
        {
          path: ["flows", elementSubject(closed.nodes.find((node) => node.id === 3)!), "edit"],
          value: { value: 250 },
        },
      ],
      "Edit fan airflow",
    );
    await screen.findByRole("button", { name: "Undo Edit fan airflow" });
    const command = async (id: string, commandKey: string) => {
      const response = await f.post("/actions", {
        id,
        key: commandKey,
        target: f.target,
        input: { work: { key: { ...f.key, route: "fans" }, revision: staged.revision } },
      });
      expect(response.ok, await response.clone().text()).toBe(true);
      const receipt = await f.journal.wait(id);
      expect(receipt, JSON.stringify(receipt)).toMatchObject({ state: "succeeded" });
    };
    await command("undo-plan", "sheet.plan");
    await command("undo-apply", "sheet.apply");
    expect(f.native.get(3)).toBe(250);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Undo" }).getAttribute("aria-disabled")).toBe(
        "true",
      ),
    );
    const undo = screen.getByRole("button", { name: "Undo" });
    fireEvent(window, Object.assign(new Event("pointermove"), { movementX: 1 }));
    await userEvent.setup().hover(undo);
    await screen.findByText(/Cannot undo.*undo-apply.*already consumed/);
    fireEvent.click(undo);
    expect(f.native.get(3)).toBe(250);
    expect(screen.getByRole("button", { name: "Redo" }).getAttribute("aria-disabled")).toBe("true");
  } finally {
    view.unmount();
    mount.dispose();
    await f.close();
  }
}, 30_000);
import { createFixtureWorkDoor } from "../shell/fixture-work-door";

test("JM H17 browse an optional host route without a pin, then refuse malformed document pins", async () => {
  const module = route({
    ...families.spec,
    needs: "host",
    optionalTarget: "document",
    focus: null,
    edits: undefined,
    core: undefined,
    subject: undefined,
    goal: undefined,
    query: undefined,
    fields: {},
    picture: undefined,
    title: undefined,
    verbs: {},
    band: [],
    reads: {},
    panes: {
      main: {
        title: "Optional document",
        purpose: "Inspect exact target authority",
        body: "scroll",
        draw: (ctx) =>
          scrollBody(
            <p role="status">
              {ctx.target?.kind === "host"
                ? "Host browsing"
                : ctx.target?.kind === "document"
                  ? "Pinned document"
                  : "Document unavailable"}
            </p>,
          ),
      },
    },
  });
  const stamp = workFingerprintSchema.parse(`builtin-closure:${"a".repeat(64)}`);
  const history = createMemoryEntryHistory({ initialEntries: ["/"] });
  const address = admittedRouterAddress(history);
  const root = createRootRoute({
    component: () => (
      <KernelRoot>
        <TypedShell module={module} fingerprint={stamp} address={address} />
      </KernelRoot>
    ),
  });
  const router = createRouter({
    routeTree: root,
    history,
  });
  render(<RouterProvider router={router} />);
  await screen.findByText("Host browsing");
  await act(async () => address.write(new URLSearchParams({ target: "not JSON" }), "replace"));
  await waitFor(() =>
    expect(
      screen.queryByText("Host browsing"),
      "H17: a bad pin never falls back to host authority",
    ).toBeNull(),
  );
  expect(screen.queryByText("Pinned document")).toBeNull();
});

test("JZ B04 read a long review, dismiss with Escape and return to its opener", async () => {
  function Journey() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button onClick={() => setOpen(true)}>Review airflows</button>
        {open && (
          <ReviewSurface
            label="Update airflows"
            sentence="Change Supply"
            rows={Array.from({ length: 200 }, (_, i) => `Change ${i}`)}
            enabled
            confirm={() => {
              throw Error("Escape must not commit");
            }}
            cancel={() => setOpen(false)}
          />
        )}
      </>
    );
  }
  const view = render(<Journey />);
  const opener = screen.getByRole("button", { name: "Review airflows" });
  opener.focus();
  fireEvent.click(opener);
  const commit = await screen.findByRole("button", { name: "Commit Update airflows" });
  expect(view.container.contains(commit), "B04: review is portalled").toBe(false);
  const footer = commit.closest(".shrink-0");
  expect(footer, "Commit stays outside the scrollable change list").not.toBeNull();
  expect(footer!.previousElementSibling?.className).toContain("overflow-y-auto");
  expect(commit.textContent).toContain("Commit Update airflows");
  expect(screen.getByText("Change 199"), "B04: final change is present").toBeTruthy();
  commit.focus();
  expect(document.activeElement).toBe(commit);
  fireEvent.keyDown(commit, { key: "Escape", code: "Escape" });
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Commit Update airflows" })).toBeNull(),
  );
  await waitFor(() =>
    expect(document.activeElement, "B04: dismissal restores prior focus").toBe(opener),
  );
  // Scroll reach and footer visibility require Driver layout evidence; jsdom cannot establish either.
});

test("JZ B02 undo follows focus between typed routes, portal and hidden pane; text keeps native undo", async () => {
  const live = mounts.mountTypedRoute;
  const owners: mounts.TypedMount[] = [];
  vi.spyOn(mounts, "mountTypedRoute").mockImplementation((...args) => {
    const owner = live(...args);
    owners.push(owner);
    return owner;
  });
  const make = (key: string) =>
    route({
      ...fans.spec,
      key,
      name: key,
      needs: "browser",
      core: undefined,
      subject: undefined,
      goal: undefined,
      query: undefined,
      reads: {},
      edits: undefined,
      verbs: {},
      band: [],
      fields: {},
      picture: undefined,
      title: undefined,
      panes: {
        main: {
          title: key,
          purpose: "Focus ownership",
          body: "scroll",
          draw: () =>
            scrollBody(
              <>
                <button>{key} focus</button>
                <textarea aria-label={`${key} text`} />
                {createPortal(<button>{key} portal</button>, document.body)}
              </>,
            ),
        },
      },
    });
  const a = make("jz-a"),
    b = make("jz-b");
  const stamp = workFingerprintSchema.parse(`builtin-closure:${"a".repeat(64)}`);
  const address = () => withTestHistory();
  const addressA = address(),
    addressB = address();
  function Journey() {
    const [hidden, setHidden] = useState(false);
    return (
      <>
        <button onClick={() => setHidden(true)}>Hide B</button>
        <TypedShell module={a} fingerprint={stamp} address={addressA} />
        <RouteVisibility.Provider value={!hidden}>
          <div hidden={hidden}>
            <TypedShell module={b} fingerprint={stamp} address={addressB} />
          </div>
        </RouteVisibility.Provider>
      </>
    );
  }
  const root = createRootRoute({
    component: () => (
      <KernelRoot>
        <Journey />
      </KernelRoot>
    ),
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  render(<RouterProvider router={router} />);
  await screen.findByRole("button", { name: "jz-b focus" });
  expect(owners).toHaveLength(2);
  const undo = owners.map((owner) => vi.spyOn(owner, "stepTimeline"));
  const press = (node: HTMLElement) => {
    node.focus();
    const native = fireEvent.keyDown(node, { key: "z", code: "KeyZ", ctrlKey: true });
    fireEvent.keyUp(node, { key: "z", code: "KeyZ", ctrlKey: true });
    return native;
  };
  press(screen.getByRole("textbox", { name: "jz-a text" }));
  expect(
    undo.map((spy) => spy.mock.calls.length),
    "B02: browser retains text undo",
  ).toEqual([0, 0]);
  press(screen.getByRole("button", { name: "jz-a focus" }));
  expect(
    undo.map((spy) => spy.mock.calls.length),
    "B02: only the focused route receives undo",
  ).toEqual([1, 0]);
  press(screen.getByRole("button", { name: "jz-b portal" }));
  expect(
    undo.map((spy) => spy.mock.calls.length),
    "B02: portal belongs to B",
  ).toEqual([1, 1]);
  fireEvent.click(screen.getByRole("button", { name: "Hide B" }));
  press(screen.getByRole("button", { name: "jz-a focus" }));
  expect(
    undo.map((spy) => spy.mock.calls.length),
    "B02: hidden B cannot steal undo",
  ).toEqual([2, 1]);
});

import type { DuctSnapshot } from "@pe/ducts-domain/types";
import { inputsFor } from "@pe/ducts-domain/test-inputs";
import { SheetPane } from "./slots/sheet/pane.tsx";
import { fansCalc } from "@pe/fans-web/calc";

// Plan reviews seal model inputs, never browser pane visibility or Page pose.
import { useEffect, useReducer } from "react";
import rawMuas from "@pe/fans-domain/calc/fixtures/muas-local-20261102.json";
import { VOCABULARY } from "@pe/ducts-domain/calc/scoped-snapshot";
// The saved capture predates the required `vocabulary` and the P2-B coverage field `walk.unreadPeers`.
const realMuas = { ...rawMuas, vocabulary: VOCABULARY, walk: { ...rawMuas.walk, unreadPeers: [] } };
import { createWitness } from "../../../../tests/journey-fixtures/fans-witness.test-support.ts";
import type { ReceiptFeedState } from "../../../../packages/agent-contracts/src/work-journal-door";
import { TypedWrite } from "#/frame/chrome";
import type { ReadingDelivery } from "@pe/agent-contracts/route";
const native = vi.hoisted(() => ({ submit: vi.fn(), retained: [] as unknown[] }));
vi.mock("../../../../packages/mcps/src/shared/action-client", async (actual) => ({
  ...(await actual<object>()),
  submitAction: native.submit,
}));

const closes: (() => void)[] = [];
afterEach(() => {
  cleanup();
  closes
    .splice(0)
    .reverse()
    .forEach((close) => close());
});

// CB4-F01: replay the recorded MUAS walk through Work, Plan and the shared review DOM.
// Native responses use the new DTO; they certify presentation, not a Revit read.
test.each([1, 2])(
  "JZ first Fans plan with %i open ports chooses a scope only when unambiguous",
  async (count) => {
    const f = await createWitness(closes);
    const roster = f.typed.spec.subject?.read;
    await waitFor(() => expect(f.typed.value(roster).state).toBe("ready"));
    const value = valueOf(f.typed.value(roster));
    const rows = value.rows.slice(0, count);
    expect(rows).toHaveLength(count);
    f.typed.page.subject({ kind: "ids", ids: rows.map(stableFanKey) });
    await f.typed.whenWritable();
    native.submit.mockReset();
    native.submit.mockRejectedValue(Error("Plan received"));
    const revision = f.fans.work()?.revision;
    expect(f.typed.owner()?.doc.writeIntent).toEqual({});
    render(<TypedWrite mount={f.typed} id="losses" />);
    fireEvent.click(screen.getByRole("button", { name: "plan Write to Revit" }));
    if (count === 2) {
      expect(
        await screen.findByText("Choose a fan port in Write scope in Inputs, then plan again."),
      ).toBeTruthy();
      expect(native.submit).not.toHaveBeenCalled();
      expect(f.fans.work()?.revision).toBe(revision);
    } else {
      await waitFor(() => expect(native.submit).toHaveBeenCalledTimes(1));
      const { unitId, portIndex } = rows[0];
      expect(f.typed.owner()?.doc.writeIntent.edit?.value).toEqual({ walk: { unitId, portIndex } });
      expect(native.submit).toHaveBeenCalledWith(
        expect.objectContaining({
          key: "sheet.plan",
          input: expect.objectContaining({
            work: expect.objectContaining({ revision: (revision ?? 0) + 1 }),
          }),
        }),
      );
    }
  },
);

test("JZ Fans native before: stage, Plan, inspect method and unset pressure; unreadable holds Apply", async () => {
  for (const unreadable of [false, true]) {
    const capture = structuredClone(realMuas);
    let deliverRead: ReadingDelivery | undefined;
    native.submit.mockImplementation(async () => {
      const input = f.inputs.get("fans:sheet.plan") as { work: unknown };
      return {
        id: "native-before-plan",
        state: "succeeded",
        result: {
          previewOnly: true,
          derivedRequest: {
            components: [{ id: 14607308, inWg: 0.03980584344921083, source: "damper CD9-1" }],
            equipmentFlows: [{ id: 14577391, cfm: 1000, source: "Work" }],
          },
          takenAt: "2026-11-07T19:06:18.171Z",
          seal: {
            caller: { kind: "human", via: "local" },
            requestHash: "sealed",
            work: { handle: input.work },
            documentMark: {
              session: "fixture",
              openId: "fans",
              observedSince: null,
              changedAt: null,
            },
            incarnation: {},
            dependencies: "exact",
          },
          value: {
            previewOnly: true,
            writes: [
              {
                id: 14607308,
                kind: "component",
                outcome: unreadable ? "refused" : "planned",
                elementLabel: 'Mechanical Damper 10"',
                uniqueId: "cd545b04-afd3-4993-836f-9b3d8116003a-00dee3cc",
                parameter: "Specific Loss",
                scope: "instance",
                before: unreadable ? null : "unset",
                after: unreadable ? null : "0.0398 in-wg",
                reason: unreadable ? "Revit refused the read: element is inaccessible" : null,
                changes: unreadable
                  ? null
                  : [
                      { parameter: "Loss Method", before: "ashrae-table", after: "specific-loss" },
                      { parameter: "Specific Loss", before: "unset", after: "0.0398 in-wg" },
                    ],
                reportedPressureDropInWg: unreadable ? null : 0.025,
              },
              {
                id: 14577391,
                kind: "equipment-flow",
                outcome: "planned",
                elementLabel: "MUAS-1",
                uniqueId: "78fb66ed-41aa-47c4-907e-6ccf601ad7b3-00de62f1",
                parameter: "PE_M_Fan_AirFlowDesign",
                scope: "instance",
                before: "880 cfm",
                after: "1000 cfm",
              },
            ],
            counts: {
              planned: unreadable ? 1 : 2,
              refused: unreadable ? 1 : 0,
              written: 0,
              unchanged: 0,
            },
            storeRevision: 0,
            systemsAfter: null,
          },
        },
      };
    });
    const f = await createWitness(closes, new Map(), {
      "fans.calc-detail-snapshot": {
        kind: "use",
        open(_ctx, deliver) {
          deliverRead = deliver;
          deliver({ kind: "complete", value: capture, revision: 1 });
        },
      },
    });
    await vi.waitFor(() => expect(f.fans.work()).not.toBeNull());
    await f.ws.apply(
      f.fans.workBasis()!.token.scope.identity.work!,
      "fans",
      { kind: "human", via: "local" },
      [
        {
          path: ["writeIntent"],
          value: { edit: { value: { walk: { unitId: 14577391, portIndex: 2 } } } },
        },
        {
          path: [
            "equipmentFlows",
            elementSubject(realMuas.nodes.find((node) => node.id === 14577391)!),
            "edit",
          ],
          value: { value: 1000 },
        },
      ],
      f.fans.work()!.revision,
    );
    await vi.waitFor(() =>
      expect(
        f.fans.work()!.value.equipmentFlows[
          elementSubject(realMuas.nodes.find((node) => node.id === 14577391)!)
        ]?.edit?.value,
      ).toBe(1000),
    );
    f.fans.refresh("value");
    for (const id of ["value"])
      await vi.waitFor(() =>
        expect(f.fans.readingStatus(id).snapshot).toMatchObject({ state: "ready" }),
      );
    function WriteReview() {
      const [, changed] = useReducer((n) => n + 1, 0);
      useEffect(() => f.fans.subscribe(changed), []);
      return <TypedWrite mount={f.typed} id="losses" />;
    }
    render(<WriteReview />);
    await act(async () =>
      fireEvent.click(screen.getByRole("button", { name: "plan Write to Revit" })),
    );
    await waitFor(() => expect(f.fans.review("losses")?.cells?.length).toBeGreaterThan(0));
    const reviewTrigger = screen.getByRole("button", { name: /Write to Revit.*planned/ });
    if (reviewTrigger.getAttribute("aria-expanded") !== "true")
      await act(async () => fireEvent.click(reviewTrigger));
    const rows = [...document.querySelectorAll("[data-write-cell]")].map((row) => row.textContent!);
    if (unreadable) {
      expect
        .soft(
          rows.some(
            (row) =>
              row.includes('Mechanical Damper 10"') &&
              row.includes("14607308") &&
              row.includes("Specific Loss") &&
              row.includes("element is inaccessible"),
          ),
        )
        .toBe(true);
      expect
        .soft(
          screen.queryByRole("button", { name: "Write to Revit" }),
          "unreadable native target holds the entire intent",
        )
        .toBeNull();
    } else {
      for (const words of [
        ['Mechanical Damper 10"', "14607308", "Loss Method", "ASHRAE table", "Specific Loss"],
        [
          'Mechanical Damper 10"',
          "14607308",
          "Specific Loss",
          "unset",
          "0.0398 in-wg",
          "reported effective pressure",
          "0.025 in-wg",
        ],
        ["MUAS-1", "14577391", "PE_M_Fan_AirFlowDesign", "instance", "880 cfm", "1000 cfm"],
      ])
        expect
          .soft(
            rows.some((row) => words.every((word) => row.includes(word))),
            words.join(" / "),
          )
          .toBe(true);
      expect.soft(rows).toHaveLength(3);
      expect
        .soft(screen.getByRole("button", { name: "Write to Revit" }).hasAttribute("disabled"))
        .toBe(false);
      const write = Promise.withResolvers<unknown>();
      native.submit.mockImplementationOnce(() => write.promise);
      fireEvent.click(screen.getByRole("button", { name: "Write to Revit" }));
      try {
        await waitFor(() =>
          expect(native.submit).toHaveBeenLastCalledWith(
            expect.objectContaining({ key: "sheet.apply" }),
          ),
        );
        expect(screen.queryByText("Apply is held: Plan the current Work first")).toBeNull();
        expect(screen.getByText("Applying…")).toBeTruthy();
        const previous = f.typed.value();
        expect(previous).toHaveProperty("value");
        const raced = deliverRead!;
        await act(async () =>
          raced({
            kind: "document-changed",
          }),
        );
        expect(f.typed.value()).toMatchObject({
          state: "refreshing",
          reason: "Applying changes. The view will refresh when the write finishes.",
          value: "value" in previous ? previous.value : undefined,
        });
        expect(screen.queryByText(/changed since plan/)).toBeNull();
      } finally {
        await act(async () =>
          write.resolve({ id: "native-write", state: "succeeded", result: {} }),
        );
      }
      expect(screen.getByText("Write to Revit sent")).toBeTruthy();
      await waitFor(() => expect(f.typed.value().state).toBe("ready"));
      const refreshed = f.typed.value();
      await act(async () => deliverRead!({ kind: "document-changed" }));
      expect(f.typed.value()).toMatchObject({
        state: "refreshing",
        reason: "The document changed. Refreshing…",
        value: "value" in refreshed ? refreshed.value : undefined,
      });
      await act(async () => deliverRead!({ kind: "complete", value: capture, revision: 2 }));
      expect(f.typed.value().state).toBe("ready");
      await act(async () => deliverRead!({ kind: "failure", error: "Offline" }));
      expect(f.typed.value()).toMatchObject({ state: "stale", reason: "Offline" });
    }
    cleanup();
    closes
      .splice(0)
      .reverse()
      .forEach((close) => close());
  }
});

test.each([
  { large: false, stale: false },
  { large: true, stale: false },
  { large: false, stale: true },
])(
  "JZ late Fans plan receipt reconciles against current Work ($large oversized reading, $stale stale Work)",
  async ({ large, stale }) => {
    native.retained.length = 0;
    const capture = structuredClone(realMuas);
    if (large) capture.document.title = "large-model-evidence".repeat(65536);
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
    if (large) expect(bytes(capture)).toBeGreaterThan(1024 * 1024);
    let plan!: (result: unknown) => void;
    const snapshots: ReadingDelivery[] = [];
    const snapshot: ReadingDelivery = (frame) => snapshots.forEach((deliver) => deliver(frame));
    native.submit.mockImplementation(
      () =>
        new Promise((resolve) => {
          plan = resolve;
        }),
    );
    const receiptSubscribers = new Set<(state: ReceiptFeedState) => void>();
    const receipts: WorkJournalDoor["receipts"] = () => ({
      subscribe(deliver) {
        receiptSubscribers.add(deliver);
        return () => {
          receiptSubscribers.delete(deliver);
        };
      },
    });
    const f = await createWitness(
      closes,
      new Map(),
      {
        "fans.calc-detail-snapshot": {
          kind: "use",
          open(_ctx, deliver) {
            snapshots.push(deliver);
            deliver({ kind: "complete", value: capture, revision: 1 });
          },
        },
      },
      undefined,
      receipts,
    );
    await vi.waitFor(() => expect(f.fans.work()).not.toBeNull());
    const key = f.fans.workBasis()!.token.scope.identity.work!;
    await f.ws.apply(
      key,
      "fans",
      { kind: "pea", thread: "test-thread" },
      [
        {
          path: ["writeIntent"],
          value: { edit: { value: { walk: { unitId: 14577391, portIndex: 2 } } } },
        },
        {
          path: [
            "equipmentFlows",
            elementSubject(realMuas.nodes.find((node) => node.id === 14577391)!),
            "edit",
          ],
          value: { value: 925, ref: "test" },
        },
      ],
      f.fans.work()!.revision,
    );
    await vi.waitFor(() => expect(f.fans.work()!.value.writeIntent).toBeTruthy());
    f.fans.refresh("value");
    for (const id of ["value"])
      await vi.waitFor(() => {
        const snapshot = f.fans.readingStatus(id).snapshot;
        if (snapshot.state === "refused") throw Error(`${id}: ${refusalOf(snapshot)}`);
        expect(snapshot).toMatchObject({ state: "ready" });
      });
    function Write() {
      const [, changed] = useReducer((n) => n + 1, 0);
      useEffect(() => f.fans.subscribe(changed), []);
      return <TypedWrite mount={f.typed} id="losses" />;
    }
    render(<Write />);
    await act(async () =>
      fireEvent.click(screen.getByRole("button", { name: "plan Write to Revit" })),
    );
    // The native mount retains handles and hash dependencies; it never serializes a Value into a token.
    expect(bytes(f.fans.workBasis())).toBeLessThan(2048);
    expect(plan).toBeTypeOf("function");
    // /fans owns no /ducts Work (ruling 2026-11-10): its plan carries its own handle; the host reads /ducts.
    const input = f.inputs.get("fans:sheet.plan") as { work: unknown; readWorks?: object };
    expect(input.work).toMatchObject({ key: { route: "fans" } });
    expect(Object.keys(input.readWorks ?? {})).toEqual([]);
    // H1: a plan the host refuses after invoke returned shows its reason, arms nothing, and retries clean.
    const refusedText = "Fans Work belongs to another document";
    await act(async () => plan({ id: "plan-refused", state: "refused", error: refusedText }));
    const outcome = screen.getByText("Couldn’t finish the plan.");
    expect(outcome.getAttribute("data-write-outcome")).toBe("refused");
    const details = outcome.nextElementSibling;
    if (!(details instanceof HTMLDetailsElement)) throw Error("Refused Plan needs details");
    fireEvent.click(within(details).getByText("Technical details"));
    expect(details.open).toBe(true);
    expect(within(details).getByText(refusedText)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Write to Revit" })).toBeNull();
    const trigger = screen.getByRole("button", { name: "plan Write to Revit" });
    const stagedRevision = f.fans.work()!.revision;
    const setTimeout = globalThis.setTimeout;
    let expireObservation: (() => void) | undefined;
    using clock = vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, ms, ...args) => {
      if (ms === 30_000) expireObservation = () => callback(...args);
      return setTimeout(callback, ms, ...args);
    });
    await act(async () => fireEvent.click(trigger));
    await act(async () => fireEvent.click(trigger));
    expect(f.fans.reviewRefusal("losses")).toBeNull();
    expect(document.body.textContent).not.toContain(refusedText);
    const beforeSwitch = f.typed.value().publication!.evaluation;
    const beforeReads = f.calls.get("fans:fans.calc");
    // The shell releases the retained typed mount while another pane is expanded.
    await act(async () => {
      f.typed.release();
      f.typed.subscribe(() => {})();
      f.typed.page.pose({ layers: [] });
    });
    expect(f.fans.work()!.revision).toBe(stagedRevision);
    expect(f.calls.get("fans:fans.calc")).toBeGreaterThan(beforeReads!);
    await waitFor(() => expect(f.typed.value().state === "ready").toBe(true));
    expect(f.typed.value().publication!.evaluation).toBe(beforeSwitch);
    if (stale) {
      await act(async () => {
        await f.ws.apply(
          key,
          "fans",
          { kind: "human", via: "local" },
          [
            {
              path: [
                "equipmentFlows",
                elementSubject(realMuas.nodes.find((node) => node.id === 14577391)!),
                "edit",
              ],
              value: { value: 950 },
            },
          ],
          stagedRevision,
        );
      });
      await waitFor(() => expect(f.fans.work()!.revision).toBeGreaterThan(stagedRevision));
    }
    await act(async () => {
      // The journal is still running when the browser's former 30 s deadline elapses.
      clock.mockRestore();
      expireObservation?.();
      plan({
        id: "plan-retention",
        state: "succeeded",
        result: {
          previewOnly: true,
          takenAt: "2026-11-05T00:00:00Z",
          derivedRequest: { equipmentFlows: [{ id: 14577391, cfm: 925, source: "test" }] },
          seal: {
            caller: { kind: "human", via: "local" },
            requestHash: "sealed",
            work: { handle: input.work },
            documentMark: {
              session: "fixture",
              openId: "fans",
              observedSince: null,
              changedAt: null,
            },
            incarnation: {},
            dependencies: "exact",
          },
          response: {
            writes: [
              {
                id: 14577391,
                kind: "equipment-flow",
                outcome: "planned",
                before: "880 cfm",
                after: "925 cfm",
              },
            ],
            counts: { planned: 1, written: 0, refused: 0, unchanged: 0 },
          },
        },
      });
    });
    if (stale) {
      expect(f.fans.reviewRefusal("losses")?.message).toMatch(/stale/i);
      expect(screen.queryByRole("button", { name: "Write to Revit" })).toBeNull();
      return;
    }
    expect(f.fans.review("losses")).toMatchObject({
      stale: false,
      // Amendment 2 item 1: the review author is the Work cell's host-stamped `by`, and Pea staged this cell.
      cells: [{ before: "880 cfm", author: "pea" }],
    });
    expect(f.fans.review("losses")!.rows[0]).toContain("MUAS-1");
    expect(planned(f.typed.verb("losses")).read()?.preview).toBeTruthy();
    const reviewTrigger = screen.getByRole("button", { name: /Write to Revit.*planned/ });
    if (reviewTrigger.getAttribute("aria-expanded") !== "true")
      await act(async () => fireEvent.click(reviewTrigger));
    expect(
      (await screen.findByRole("button", { name: "Write to Revit" })).hasAttribute("disabled"),
    ).toBe(false);
    expect(document.querySelector("[data-write-cell]")?.textContent).toContain("925 cfm");
    expect(f.fans.work()!.revision).toBe(stagedRevision);
    // New naming evidence must revoke the old before/after review rather than silently re-present it.
    const moved = structuredClone(capture);
    moved.document.title = "changed model evidence";
    act(() => {
      f.fans.refresh("value");
      snapshot({ kind: "complete", value: moved, revision: 2 });
    });
    expect(f.fans.review("losses")).toMatchObject({ stale: true, rows: [], cells: [] });
    expect(() => f.fans.confirm("losses")).toThrow(/stale/i);
  },
);

test("JZ B03 people choose named subjects in pending Families scope", pendingFamiliesChoice);

/** Retained Families publication + ready Work reproduce the Driver's post-Start refresh. */
async function pendingFamiliesChoice() {
  const doc = familiesRouteState.schema.parse({});
  const catalogue = {
    summary: {
      totalFamilies: 1,
      placedFamilies: 0,
      unplacedFamilies: 1,
      totalTypes: 1,
      totalPlacedInstances: 0,
      truncated: false,
    },
    families: [
      {
        familyId: 1,
        familyUniqueId: "air-tag",
        familyName: "Air Terminal Tag",
        categoryName: "Air Terminal Tags",
        typeCount: 1,
        placedInstanceCount: 0,
        types: [{ typeName: "Standard" }],
      },
    ],
    issues: [],
  };
  // Only this retained publication boundary is replayed. Schedules below retains its real host HTTP reads/actions.
  const packet = families.spec.core!.output.parse({
    key: "b03-families",
    generation: 1,
    version: 1,
    state: "current",
    value: {
      data: {
        familiesWork: doc,
        catalog: catalogue,
        categories: ["Air Terminal Tags"],
        observation: null,
        rows: [],
        facts: {},
        params: [],
        pivotRows: [],
        pivotFamilies: [],
        outcomes: [],
        activeReadId: null,
        editRefusal: "Read these families before editing",
      },
      evaluation: "b03-families",
      inputs: "b03-families",
      coverage: { requested: [], covered: [], unknown: [], refused: [] },
      origin: { kind: "fixture", name: "post-start-families" },
      works: [],
      trace: [],
      freshness: "current",
    },
  });
  const release = Promise.withResolvers<void>();
  let hold = false;
  const tasks = new Set<Promise<void>>();
  const source: UseSource = {
    kind: "use",
    open(ctx, deliver) {
      const task = (hold ? release.promise : Promise.resolve()).then(() => {
        if (!ctx.signal.aborted) deliver({ kind: "complete", value: packet, revision: 1 });
      });
      tasks.add(task);
      void task.finally(() => tasks.delete(task));
      return () => {};
    },
  };
  let search = new URLSearchParams();
  const mount = mounts.mountTypedRoute(
    families,
    {
      admission: testAdmission,
      address: withTestHistory({
        read: () => new URLSearchParams(search),
        write: (next) => {
          search = new URLSearchParams(next);
        },
        subscribe: () => () => {},
      }),
      fixture: null,
      target: { kind: "document", ref: { session: "b03-families", openId: "project" } },
      work: { address: address("C:/Models/B03-Families.rvt"), open: null },
      custody: { current: () => true },
    },
    workFingerprintSchema.parse(`builtin-closure:${"a".repeat(64)}`),
    {
      work: createFixtureWorkDoor(familiesRouteState, doc),
      sources: { "families.view": source },
    },
  );
  function Journey() {
    useSyncExternalStore(mount.subscribe, mount.revision, mount.revision);
    return (
      <KeyScopeHost id="b03-families">
        <TypedChrome mount={mount} />
      </KeyScopeHost>
    );
  }
  const root = createRootRoute({ component: Journey });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ["/families"] }),
  });
  const view = render(<RouterProvider router={router} />);
  try {
    await screen.findByRole("option", { name: "Air Terminal Tags" });
    await waitFor(() => expect(mount.work()).not.toBeNull());
    await waitFor(() => expect(mount.value().state === "ready").toBe(true));
    hold = true;
    await act(async () => mount.refresh());
    expect(mount.value(), "B03 Families: pending refresh retains named choices").toMatchObject({
      state: "refreshing",
    });
    const before = { work: mount.work(), page: mount.page.read(), url: search.toString() };
    const category = screen.getByRole("option", { name: "Air Terminal Tags" });
    const member = screen.getByRole("option", { name: "Air Terminal Tag" });
    expect
      .soft(
        category.getAttribute("aria-disabled"),
        "B03 Families: pending category is visibly disabled, not a swallowed choice",
      )
      .toBe("true");
    expect
      .soft(
        member.getAttribute("aria-disabled"),
        "B03 Families: the same refusal governs family choices",
      )
      .toBe("true");
    expect
      .soft(
        screen.queryByText("Family scope unavailable"),
        "B03 Families: scope refusal is visible before interaction",
      )
      .not.toBeNull();
    const group = screen.getByRole("group", { name: "Family scope" });
    expect
      .soft(group.textContent, "B03 Families: scope refusal names the pending Reading")
      .toContain("Reading...");
    await act(async () => {
      fireEvent.click(category);
      fireEvent.click(member);
    });
    expect(
      { work: mount.work(), page: mount.page.read(), url: search.toString() },
      "B03 Families: a refused choice commits nothing",
    ).toEqual(before);
    expect(
      familiesRouteState.schema.parse(mount.work()?.value).scope.edit,
      "B03 Families: no category was queued secretly",
    ).toBeUndefined();
    await act(async () => {
      release.resolve();
    });
    await waitFor(() => expect(mount.value().state === "ready").toBe(true));
    expect(
      screen.getByRole("option", { name: "Air Terminal Tags" }).getAttribute("aria-disabled"),
      "B03 Families: current basis re-enables scope choices",
    ).not.toBe("true");
    expect(familiesRouteState.schema.parse(mount.work()?.value).scope.edit).toBeUndefined();
  } finally {
    release.resolve();
    view.unmount();
    mount.dispose();
    await Promise.all(tasks);
  }
}
// Only the conversation/reading boundaries are recorded. RouteDock, Activity, typed Family,
// Work feeds, file persistence and the Host view HTTP handler remain production owners.
const conversation = vi.hoisted(() => ({ value: null as unknown }));
vi.mock("../workbench/provider", () => ({ useWorkbench: () => conversation.value }));
vi.mock("../chat/chat-shell", () => ({ ChatShell: () => null }));

test("the first Family scope edit starts Work through its admitted Place", async () => {
  const j = await familiesJourney({ start: false });
  function Journey() {
    useSyncExternalStore(j.mount.subscribe, j.mount.revision, j.mount.revision);
    return (
      <KeyScopeHost id="first-family-edit">
        <TypedChrome mount={j.mount} />
      </KeyScopeHost>
    );
  }
  const root = createRootRoute({ component: Journey });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ["/families"] }),
  });
  render(<RouterProvider router={router} />);
  try {
    const category = await screen.findByRole("option", { name: "Air Terminal Tags" });
    expect(screen.queryByRole("button", { name: /^Start$/ })).toBeNull();
    expect(j.mount.owner()?.absent).toBe(true);
    expect(category.getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(category);
    await j.ready();
    await waitFor(() =>
      expect(j.mount.owner()?.doc.scope.edit?.value.categoryNames).toEqual(["Air Terminal Tags"]),
    );
    const receipts = (await j.host.journal.list()).filter((row) => row.key === "work.start");
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.state).toBe("succeeded");
  } finally {
    await j.close();
  }
}, 60000);

test("JZ E8-12 close a Place clears a capacity refusal and permits another Place", async () => {
  const [
    { createRoute },
    { RegistryContext },
    { appAtomRegistry },
    { R4Frame },
    { createChatPageStore },
    { ShellKernelRoot, ShellNavigation },
  ] = await Promise.all([
    import("@tanstack/react-router"),
    import("@effect/atom-react"),
    import("../shell/owner"),
    import("../frame/r4"),
    import("../workbench/store"),
    import("../shell/kernel-root"),
  ]);
  await import("../routes/__root");
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  await seedPlaces(
    Array.from({ length: 12 }, (_, i) => ({
      id: `aaaaaaaa-0000-4000-8000-${String(i).padStart(12, "0")}`,
      route: "families",
      link: "/families",
      at: new Date().toISOString(),
    })),
  );
  const store = createChatPageStore({
    registry: appAtomRegistry,
    search: { patch: async () => {} },
  });
  conversation.value = { store, threads: [] };
  const module = route({
    ...families.spec,
    key: "families",
    address: "/families",
    name: "Families",
    needs: "browser",
    core: undefined,
    subject: undefined,
    goal: undefined,
    query: undefined,
    reads: {},
    edits: undefined,
    verbs: {},
    band: [],
    fields: {},
    picture: undefined,
    title: undefined,
    panes: {
      main: {
        title: "Families",
        purpose: "Place capacity",
        body: "scroll",
        draw: () => scrollBody(<p>Families body</p>),
      },
    },
  });
  const root = createRootRoute({
    component: () => (
      <RegistryContext.Provider value={appAtomRegistry}>
        <ShellKernelRoot {...shellTestPorts}>
          <ShellNavigation>
            <OpenOwnerContext value={inertOpenOwner}>
              <R4Frame renderRoute={(body) => body}>{null}</R4Frame>
            </OpenOwnerContext>
          </ShellNavigation>
        </ShellKernelRoot>
      </RegistryContext.Provider>
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: "/families",
        component: () => (
          <TypedShell
            module={module}
            fingerprint={workFingerprintSchema.parse(`builtin-closure:${"a".repeat(64)}`)}
          />
        ),
      }),
    ]),
    history: createMemoryEntryHistory({ initialEntries: ["/families"] }),
  });
  try {
    await router.load();
    render(<RouterProvider router={router} />);
    await screen.findByText("Families body");
    fireEvent.click(screen.getByRole("button", { name: /^Tool: / }));
    fireEvent.click(screen.getByRole("button", { name: "Open another Place on this route" }));
    await screen.findByText("This machine keeps 12 Places; close one first.");
    fireEvent.click(screen.getByRole("button", { name: /^Tool: / }));
    fireEvent.click(screen.getAllByRole("button", { name: "Close Families" })[11]!);
    await waitFor(() => expect(placesHost.read()).toHaveLength(11));
    expect(screen.queryByText("This machine keeps 12 Places; close one first.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open another Place on this route" }));
    await waitFor(() => expect(placesHost.read()).toHaveLength(12));
  } finally {
    cleanup();
    sessionStorage.clear();
    vi.unstubAllGlobals();
    conversation.value = null;
  }
});

test("a changed Place refuses a close until the user acts on the new row", async () => {
  const { hostList } = await import("#/shell/kernel-places.test-support");
  const { ShellNavigation, useShellNavigation } = await import("../shell/kernel-root");
  const host = hostList();
  const tab = {
    id: crypto.randomUUID(),
    route: "families",
    link: "/families",
    at: new Date().toISOString(),
  };
  host.seed([tab]);
  let race = true;
  const sendPlace: typeof host.sendPlace = async (act) => {
    if (race) {
      race = false;
      host.seed([{ ...tab, at: "2026-11-25T14:20:00Z" }]);
    }
    return host.sendPlace(act);
  };
  function Controls() {
    const nav = useShellNavigation()!;
    return (
      <>
        <button onClick={() => void nav.close(nav.tabs[0]!)}>Close Place</button>
        {nav.failure && <p role="alert">{nav.failure}</p>}
      </>
    );
  }
  const root = createRootRoute({
    component: () => (
      <KernelRoot readings={host.readings} sendPlace={sendPlace}>
        <ShellNavigation>
          <Controls />
        </ShellNavigation>
      </KernelRoot>
    ),
  });
  const router = createRouter({ routeTree: root, history: createMemoryEntryHistory() });
  render(<RouterProvider router={router} />);
  const close = await screen.findByRole("button", { name: "Close Place" });
  fireEvent.click(close);
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Places update refused (stale-basis).",
  );
  fireEvent.click(close);
  await waitFor(() => expect(host.read()).toEqual([]));
  expect(screen.queryByRole("alert")).toBeNull();
});

test("JZ E8-03 a typed Fans refused Plan explains the atomic Apply hold at the action area", async () => {
  const capture = structuredClone(realMuas) as unknown as DuctSnapshot;
  Object.assign(capture.nodes.find((node) => node.id === 14577391)!, { flowParameter: null });
  capture.slots = { ...capture.slots!, fanFlow: "PE_M_Fan_AirFlowDesign" };
  // Controlled native-input twins exercise label disambiguation; this is not a native-model claim.
  const damper = capture.nodes.find((node) => node.id === 14607308)!;
  Object.assign(damper, { partType: "Damper" });
  capture.nodes.push({
    ...structuredClone(damper),
    id: 99999991,
    uniqueId: "fixture-other-damper",
    levelId: 30,
    connectors: [],
  });
  const f = await createWitness(closes, new Map(), {
    "fans.calc-detail-snapshot": {
      kind: "use",
      open(_ctx, deliver) {
        deliver({ kind: "complete", value: capture, revision: 1 });
      },
    },
  });
  await vi.waitFor(() => expect(f.fans.work()).not.toBeNull());
  const key = f.fans.workBasis()!.token.scope.identity.work!;
  await f.ws.apply(
    key,
    "fans",
    { kind: "human", via: "local" },
    [
      {
        path: ["writeIntent"],
        value: { edit: { value: { walk: { unitId: 14577391, portIndex: 2 } } } },
      },
      {
        path: [
          "equipmentFlows",
          elementSubject(realMuas.nodes.find((node) => node.id === 14577391)!),
          "edit",
        ],
        value: { value: 925, ref: "test" },
      },
    ],
    f.fans.work()!.revision,
  );
  f.fans.refresh("value");
  await vi.waitFor(() => expect(f.typed.value().state === "ready").toBe(true));
  const reason = "MUAS-1: missing PE_M_Fan_AirFlowDesign; add the missing parameter";
  native.submit.mockImplementation(async () => ({
    id: "atomic-hold",
    state: "succeeded",
    result: {
      previewOnly: true,
      planRefusal: reason,
      seal: {
        caller: { kind: "human", via: "local" },
        requestHash: "atomic-hold",
        work: { handle: (f.inputs.get("fans:sheet.plan") as { work: unknown }).work },
        documentMark: { session: "fixture", openId: "fans", observedSince: null, changedAt: null },
        incarnation: null,
        dependencies: "exact",
      },
      value: {
        writes: [
          { id: 14577391, kind: "equipment-flow", outcome: "refused", before: null, reason },
          {
            id: 14607308,
            kind: "component",
            outcome: "planned",
            parameter: "Specific Loss",
            before: "unset",
            after: "0.0398 in-wg",
          },
          { kind: "store", outcome: "planned", before: "absent", after: "revision 1" },
        ],
        counts: { refused: 1, planned: 2, written: 0, unchanged: 0 },
      },
    },
  }));
  function Write() {
    const [, changed] = useReducer((n) => n + 1, 0);
    useEffect(() => f.fans.subscribe(changed), []);
    return <TypedWrite mount={f.typed} id="losses" />;
  }
  render(<Write />);
  fireEvent.click(screen.getByRole("button", { name: "plan Write to Revit" }));
  await screen.findByRole("button", { name: /Write to Revit.*planned/ });
  const trigger = screen.getByRole("button", { name: /Write to Revit.*planned/ });
  if (trigger.getAttribute("aria-expanded") !== "true") fireEvent.click(trigger);
  expect(screen.queryByRole("button", { name: "Write to Revit" })).toBeNull();
  const explanation = screen.getByRole("status");
  expect(explanation.textContent).toBe(`Apply is held: ${reason}`);
  expect(explanation.parentElement?.textContent).toContain("Esc");
  expect(screen.getByText("Computed losses written back")).toBeTruthy();
  expect(screen.getByText("Pe loss record")).toBeTruthy();
  expect(document.body.textContent).toContain("unset");
  expect(document.body.textContent).toContain("14607308");
  expect(document.body.textContent).toMatch(/damper/i);
  expect(document.body.textContent).toContain("Level 2/Upper Level");
  cleanup();
  // The recorded adapter has no unit rows; prepare the native input model before rendering.
  const nativeInputs = inputsFor(capture);
  const slot = { ...fansCalc, bindings: { equipmentFlows: fansCalc.bindings.equipmentFlows } };
  function MissingFlow({ ctx }: { ctx: any }) {
    const data = ctx.value.value;
    if (!data.open) throw Error("The native Fan must be open");
    const value = {
      ...ctx.value,
      value: { ...data, calcView: { ...data.calcView, inputs: nativeInputs } },
    };
    return <SheetPane ctx={{ draw: { ...ctx, value }, slot }} />;
  }
  render(f.typed.draw("calc-inputs", (ctx) => <MissingFlow ctx={ctx} />) as React.ReactElement);
  expect(
    document.querySelector('[data-body="locked"]'),
    "The missing native parameter locks the actual typed cell before Plan",
  ).not.toBeNull();
  expect(document.body.innerHTML).toContain("PE_M_Fan_AirFlowDesign");
});

// The declared roster is the route's sole subject-choice surface, even on another pane.
test.each(["Fans", "Ducts"] as const)(
  "JZ C042 %s subject-list declaration suppresses the header chooser across panes",
  async (name) => {
    const { useAdmittedSubject } = await import("@pe/web-kernel/shell/subject");
    const read = fans.spec.core!;
    const declared =
      name === "Fans" ? fans.spec.panes["calc-roster"] : ducts.spec.panes["e-systems"];
    function Roster({ ctx }: { ctx: any }) {
      const subject = useAdmittedSubject()!;
      const first = fans.spec.subject!.options(ctx.value.value)[0]!;
      return (
        <section aria-label="Fan subject list">
          <button onClick={() => subject.add([first.id])}>{first.label}</button>
        </section>
      );
    }
    for (const pane of ["detail", "roster"] as const) {
      const module = route({
        ...fans.spec,
        needs: "browser",
        edits: undefined,
        verbs: {},
        band: [],
        reads: {},
        subject: { ...fans.spec.subject!, pane: "roster", read },
        panes: {
          roster: {
            subjectList: declared.subjectList,
            title: "Fan list",
            purpose: "Choose the subject",
            read: { ...read },
            body: "scroll",
            draw: (ctx) => scrollBody(<Roster ctx={ctx} />),
          },
          detail: {
            title: "Detail",
            purpose: "Inspect the subject",
            read: { ...read },
            body: "scroll",
            draw: () => scrollBody(<p>Subject detail</p>),
          },
        },
      });
      const mount = mounts.mountTypedRoute(
        module,
        {
          admission: testAdmission,
          target: { kind: "host" },
          fixture: "layout",
          work: { address: null, open: null },
          address: withTestHistory(),
          custody: { current: () => true },
        },
        workFingerprintSchema.parse(`builtin-closure:${"a".repeat(64)}`),
      );
      const router = createRouter({
        routeTree: createRootRoute({
          component: () => <TypedChrome mount={mount} />,
        }),
        history: createMemoryHistory({ initialEntries: ["/"] }),
      });
      const view = render(<RouterProvider router={router} />);
      try {
        if (pane === "detail") await screen.findByText("Subject detail");
        else await screen.findByRole("region", { name: "Fan subject list" });
        expect(
          screen.queryByRole("button", { name: "Choose fan" }),
          "One subject capability has one choice path",
        ).toBeNull();
        if (pane === "roster") {
          const first = fans.spec.subject!.options(valueOf(mount.value()))[0]!;
          fireEvent.click(screen.getByRole("button", { name: first.label }));
          expect(mount.page.read().fan).toEqual({ kind: "ids", ids: [first.id] });
        }
      } finally {
        view.unmount();
        mount.dispose();
        cleanup();
      }
    }
  },
);

test("JZ audit named subject choices preserve all none add and toggle without raw ids", async () => {
  const {
    fixture,
    ref,
    path: documentPath,
  } = await import("../../../host/tests/host-read-graph.test-support");
  const { typedSubjectDoor } = await import("../shell/typed-mount");
  const host = await fixture(true),
    tasks = new Set<Promise<unknown>>();
  const subject = fans.spec.subject;
  if (!subject?.read) throw Error("Fans must declare its roster read");
  const roster = subject.read;
  const module = route({
    ...fans.spec,
    core: roster,
    edits: undefined,
    verbs: {},
    band: [],
    subject: {
      ...subject,
      pane: "detail",
      // This journey checks chooser gestures. Use a roster that All can open under the Fans limit.
      options: (value) => subject.options(value).slice(0, 2),
    },
    panes: {
      detail: {
        title: "Subject choices",
        purpose: "Choose named subjects",
        body: "scroll",
        draw: () => scrollBody(<p>Subject choice surface</p>),
      },
    },
  });
  const unknown = stableFanKey({ uniqueId: "unknown-roster-audit", portIndex: 0 });
  let seq = 0,
    search = new URLSearchParams({ fan: JSON.stringify({ kind: "ids", ids: [unknown] }) });
  const moves: ("push" | "replace")[] = [];
  const source: UseSource = {
    kind: "use",
    open(ctx, deliver) {
      const generation = ++seq;
      const task = host.send(generation, [], undefined, `subject-${generation}`).then((value) => {
        if (!ctx.signal.aborted) deliver({ kind: "complete", value, revision: generation });
      });
      tasks.add(task);
      void task.finally(() => tasks.delete(task));
      return () => {};
    },
  };
  const mount = mounts.mountTypedRoute(
    module,
    {
      admission: testAdmission,
      target: { kind: "document", ref, key: fixtureDocumentKey(path), fence: fixtureFence(ref) },
      fixture: null,
      work: { address: documentPath, open: ref },
      custody: { current: () => true },
      address: withTestHistory({
        read: () => new URLSearchParams(search),
        write(next, history) {
          search = next;
          moves.push(history);
        },
        subscribe: () => () => {},
      }),
    },
    workFingerprintSchema.parse(`builtin-closure:${"a".repeat(64)}`),
    { sources: { "fans.calc": source } },
  );
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => <TypedChrome mount={mount} />,
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  let view: ReturnType<typeof render> | undefined;
  try {
    await Promise.allSettled([...tasks]);
    view = render(<RouterProvider router={router} />);
    await screen.findByRole("button", { name: "Choose fan" });
    await waitFor(() => expect(search.has("fan")).toBe(false));
    expect(moves).toEqual(["replace"]);
    expect(document.body.textContent).not.toContain(unknown);
    expect(screen.queryByText(/outside the current roster/)).toBeNull();
    const options = module.spec.subject!.options(valueOf(mount.value(roster)));
    expect(options).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "No fan" }));
    expect(mount.page.read().fan).toEqual({ kind: "ids", ids: [] });
    expect(moves).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "All fan" }));
    expect(mount.page.read().fan).toEqual({ kind: "all" });
    expect(moves).toHaveLength(3);
    const door = typedSubjectDoor(mount)!;
    act(() => door.add([options[0]!.id]));
    expect(mount.page.read().fan).toEqual({ kind: "all" });
    expect(moves).toHaveLength(3);
    act(() => door.clear());
    expect(moves).toHaveLength(4);
    act(() => door.add([options[0]!.id]));
    act(() => door.add([options[0]!.id, options[1]!.id]));
    expect(mount.page.read().fan).toEqual({ kind: "ids", ids: [options[0]!.id, options[1]!.id] });
    act(() => door.toggle(options[0]!.id));
    expect(mount.page.read().fan).toEqual({ kind: "ids", ids: [options[1]!.id] });
    expect(document.body.textContent).toContain(options[1]!.label);
    expect(document.body.textContent).not.toContain(String(options[1]!.id));
    expect(seq, "Subject selection does not enumerate subjects into extra roster reads").toBe(1);
  } finally {
    view?.unmount();
    mount.dispose();
    await Promise.allSettled(tasks);
    await host.close();
    cleanup();
  }
}, 60_000);

test("JZ audit optional document pins retain exact source authority and retire replaced custody", async () => {
  const resources = await import("../host/resource-state");
  const Atom = await import("effect/reactivity/Atom");
  const { machineFixture } =
    await import("../../../../packages/agent-contracts/tests/machine-fixture");
  const observed = {
    state: "ready",
    observation: {
      sessions: [
        {
          connected: true,
          sessionId: "bridge-one",
          processId: 1,
          sdkSessionId: "audit",
          openDocumentCount: 2,
          openDocuments: [
            {
              openId: "project-one",
              key: fixtureDocumentKey({ openId: "project-one" }),
              fence: fixtureFence({ session: "bridge-one", openId: "project-one" }),
              title: "Project A",
              isFamilyDocument: false,
            },
            {
              openId: "family-one",
              key: fixtureDocumentKey({ openId: "family-one" }),
              fence: fixtureFence({ session: "bridge-one", openId: "family-one" }),
              title: "Family A",
              isFamilyDocument: true,
            },
          ],
        },
      ],
    },
  };
  const inventory = Atom.make(observed),
    machine = Atom.make({ state: "ready", observation: machineFixture() });
  const atoms = vi
    .spyOn(resources, "readingAtom")
    .mockImplementation(((request: { kind: string }) =>
      request.kind === "inventory" ? inventory : machine) as typeof resources.readingAtom);
  const created: mounts.TypedMount[] = [];
  const original = mounts.mountTypedRoute;
  const factory = vi.spyOn(mounts, "mountTypedRoute").mockImplementation((...args) => {
    const m = original(...args);
    created.push(m);
    return m;
  });
  const module = route({
    ...families.spec,
    needs: "host",
    optionalTarget: "document",
    focus: null,
    edits: undefined,
    core: undefined,
    subject: undefined,
    goal: undefined,
    query: undefined,
    reads: {},
    verbs: {},
    band: [],
    fields: {},
    picture: undefined,
    title: undefined,
    panes: {
      main: {
        title: "Optional document",
        purpose: "Inspect exact document authority",
        body: "scroll",
        draw: (ctx) =>
          scrollBody(
            <p>
              {ctx.target?.kind === "document"
                ? `Pinned ${ctx.target.ref.session}/${ctx.target.ref.openId}`
                : ctx.target?.kind === "host"
                  ? "Host browsing"
                  : "No authority"}
            </p>,
          ),
      },
    },
  });
  const history = createMemoryEntryHistory({ initialEntries: ["/"] });
  const address = admittedRouterAddress(history);
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <KernelRoot>
          <TypedShell
            module={module}
            fingerprint={workFingerprintSchema.parse(`builtin-closure:${"a".repeat(64)}`)}
            address={address}
          />
        </KernelRoot>
      ),
    }),
    history,
  });
  const view = render(<RouterProvider router={router} />);
  const pin = (openId: string) => new URLSearchParams({ target: fixtureDocumentKey({ openId }) });
  try {
    await screen.findByText("Host browsing");
    await act(async () => address.write(pin("project-one"), "replace"));
    await screen.findByText("Pinned bridge-one/project-one");
    const first = created.at(-1)!;
    expect(first.target()).toMatchObject({
      kind: "document",
      key: fixtureDocumentKey({ openId: "project-one" }),
      ref: { session: "bridge-one", openId: "project-one" },
    });
    await act(async () => address.write(pin("family-one"), "replace"));
    await screen.findByText("Pinned bridge-one/family-one");
    expect(first.available(), "Old exact source custody is retired").toBe(false);
    expect(first.target()).toMatchObject({
      kind: "document",
      key: fixtureDocumentKey({ openId: "project-one" }),
      ref: { session: "bridge-one", openId: "project-one" },
    });
    for (const params of [pin("closed"), new URLSearchParams({ target: "{invalid" })]) {
      await act(async () => address.write(params, "replace"));
      expect(
        screen.queryByText("Host browsing"),
        "An invalid pin never becomes host authority",
      ).toBeNull();
      expect(screen.queryByText("Pinned bridge-one/family-one")).toBeNull();
    }
    await act(async () => address.write(new URLSearchParams(), "replace"));
    await screen.findByText("Host browsing");
  } finally {
    view.unmount();
    created.forEach((m) => m.dispose());
    factory.mockRestore();
    atoms.mockRestore();
    cleanup();
  }
});

test("JZ Plan refusal marker holds a valid sealed ancillary-only review at the typed action", async () => {
  const f = await createWitness(closes, new Map(), {
    "fans.calc-detail-snapshot": {
      kind: "use",
      open(_ctx, deliver) {
        deliver({ kind: "complete", value: structuredClone(realMuas), revision: 1 });
      },
    },
  });
  await vi.waitFor(() => expect(f.fans.work()).not.toBeNull());
  await f.ws.apply(
    f.fans.workBasis()!.token.scope.identity.work!,
    "fans",
    { kind: "human", via: "local" },
    [
      {
        path: ["writeIntent"],
        value: { edit: { value: { walk: { unitId: 14577391, portIndex: 2 } } } },
      },
      {
        path: [
          "equipmentFlows",
          elementSubject(realMuas.nodes.find((node) => node.id === 14577391)!),
          "edit",
        ],
        value: { value: 925, ref: "test" },
      },
    ],
    f.fans.work()!.revision,
  );
  f.fans.refresh("value");
  await vi.waitFor(() => expect(f.typed.value().state === "ready").toBe(true));
  const reason = "MUAS-1: required airflow parameter is missing; add the missing parameter";
  native.submit.mockClear();
  native.submit.mockImplementation(async () => ({
    id: "marker-only-plan",
    state: "succeeded",
    result: {
      previewOnly: true,
      planRefusal: reason,
      seal: {
        caller: { kind: "human", via: "local" },
        requestHash: "marker-only-plan",
        work: { handle: (f.inputs.get("fans:sheet.plan") as { work: unknown }).work },
        documentMark: { session: "fixture", openId: "fans", observedSince: null, changedAt: null },
        incarnation: null,
        dependencies: "exact",
      },
      // No refused native row can accidentally supply the shell's refusal. Only the Plan marker holds Apply.
      value: {
        writes: [{ kind: "store", outcome: "planned", before: "absent", after: "revision 1" }],
        counts: { refused: 0, planned: 1, written: 0, unchanged: 0 },
      },
    },
  }));
  function Write() {
    const [, changed] = useReducer((n) => n + 1, 0);
    useEffect(() => f.fans.subscribe(changed), []);
    return <TypedWrite mount={f.typed} id="losses" />;
  }
  render(<Write />);
  fireEvent.click(screen.getByRole("button", { name: "plan Write to Revit" }));
  const trigger = await screen.findByRole("button", { name: /Write to Revit.*planned/ });
  if (trigger.getAttribute("aria-expanded") !== "true") fireEvent.click(trigger);
  const apply = screen.getByRole("button", { name: "Write to Revit" });
  expect.soft(screen.queryByRole("status")?.textContent).toBe(`Apply is held: ${reason}`);
  expect.soft(apply.getAttribute("aria-disabled")).toBe("true");
  expect(document.body.textContent).toContain("Pe loss record");
  expect(native.submit).toHaveBeenCalledTimes(1);
  await act(async () => {
    fireEvent.click(apply);
  });
  expect(
    native.submit,
    "A valid seal and ancillary planned write cannot authorize a refused Plan",
  ).toHaveBeenCalledTimes(1);
});
