import { patched, withView } from "#/shell/typed-address";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../../packages/agent-contracts/tests/document-fixture.ts";
import { VOCABULARY } from "@pe/ducts-domain/calc/scoped-snapshot";
import { mkdtemp, stateFixture } from "../../../../tests/isolated-home/storage.ts";
import { refusalOf, valueOf } from "@pe/web-kernel/route/typed-route";
import { elementSubject } from "@pe/ducts-domain/work-subject";
import { stableFanKey } from "@pe/ducts-web/calc/model";
import { systemCode } from "@pe/ducts-web/identity";
import { expect, test, vi } from "vite-plus/test";
import { fileURLToPath } from "node:url";
import { testAdmission, testAddress, withTestHistory } from "../shell/route-address.test-support";
import retiredReads from "../../../../tests/repo-guards/src/retired-read-aliases.forbidden.json";

test("JZ Ducts chooser search box does not move across recorded Reading settlement", async () => {
  const [{ createServer }, { default: tailwind }, { openBrowser }] = await Promise.all([
    import("vite-plus"),
    import("@tailwindcss/vite"),
    import("@pe/browser"),
  ]);
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const server = await createServer({
    configFile: false,
    root,
    plugins: [tailwind() as never],
    define: {
      __PE_WEB_RECEIPT_BUILD__: JSON.stringify({
        version: "fixture",
        build: "layout",
        commit: "source",
      }),
    },
    resolve: { alias: { "#": root + "/src" }, dedupe: ["react", "react-dom"] },
    server: { host: "127.0.0.1", port: 0 },
  });
  let browser: Awaited<ReturnType<typeof openBrowser>> | undefined;
  try {
    await server.listen();
    browser = await openBrowser({
      mode: "headless",
      args: ["--disable-background-timer-throttling", "--disable-renderer-backgrounding"],
    });
    const page = await browser.page();
    const errors: unknown[] = [];
    page.subscribe((event) => {
      if (event.method === "Runtime.exceptionThrown") errors.push(event.params);
    });
    await page.send("Runtime.enable");
    await page.send("Network.enable");
    await page.send("Network.setBlockedURLs", {
      urls: ["https://fonts.googleapis.com/*", "https://fonts.gstatic.com/*"],
    });
    await page.send("Page.navigate", {
      url: server.resolvedUrls!.local[0] + "src/route/ducts-chooser-layout.fixture.html",
    });
    await vi.waitFor(
      async () => {
        expect(errors).toEqual([]);
        expect(
          await page.evaluate(() => !!document.querySelector('input[aria-label="Search systems"]')),
        ).toBe(true);
      },
      { timeout: 10_000 },
    );
    const measure = () =>
      page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const input = document.querySelector<HTMLInputElement>(
          'input[aria-label="Search systems"]',
        )!;
        const { x, y, width, height } = input.getBoundingClientRect();
        return {
          x,
          y,
          width,
          height,
          reading: !!document.querySelector('[data-reading="reading"]'),
          connected: input.isConnected,
          statuses: Array.from(document.querySelectorAll('[role="status"], [role="alert"]')).map(
            (n) => ({
              text: n.textContent,
              y: n.getBoundingClientRect().y,
              height: n.getBoundingClientRect().height,
            }),
          ),
        };
      });
    const before = await measure();
    expect(before).toMatchObject({ reading: true, connected: true });
    expect(before.width).toBeGreaterThan(0);
    expect(before.height).toBeGreaterThan(0);
    await page.evaluate(() => {
      (window as any).settleChooser();
      return null;
    });
    await vi.waitFor(async () => expect((await measure()).reading).toBe(false));
    const after = await measure();
    expect(errors).toEqual([]);
    const shift = {
      x: after.x - before.x,
      y: after.y - before.y,
      width: after.width - before.width,
      height: after.height - before.height,
    };
    console.log("Ducts chooser layout (CSS px)", JSON.stringify({ before, after, shift }));
    if (process.env.PE_CHOOSER_LAYOUT_RECEIPT)
      await writeFile(
        process.env.PE_CHOOSER_LAYOUT_RECEIPT,
        JSON.stringify({ before, after, shift }, null, 2),
      );
    expect(shift).toEqual({ x: 0, y: 0, width: 0, height: 0 });
  } finally {
    await browser?.close();
    await server.close();
  }
});
import { z } from "zod";
import { observeResources } from "@pe/runtime";
import { workFingerprintSchema, actionReceiptSchema } from "@pe/agent-contracts";
import {
  fixture,
  ref,
  path,
  gate,
  snapshot,
  roster,
} from "../../../host/tests/host-read-graph.test-support";
import { module as fans } from "@pe/fans-web/route";
import { direct, mountTypedRoute, planned } from "../shell/typed-mount";
import { createWorkFeedClient } from "../shell/work-feed-client";
import type { UseSource } from "@pe/agent-contracts/route";
import { Effect } from "effect";
import { nativeResponseSchema } from "@pe/host-contracts/decoders";
import {
  ductsPricingData,
  ductsNetworkData,
  ductsOverviewData,
} from "@pe/duct-systems-contract/ducts-read";
import { valueReadResponse } from "@pe/agent-contracts";
import { InvalidRead } from "@pe/host-internal/read-errors";
import { registeredReads } from "../../../host/src/reads/routes";
import { ductsPricing, ductsNetwork, ductsOverview } from "@pe/duct-systems-host/host";
import { fansCalc } from "@pe/fans-host/host";
import { module as ducts } from "@pe/duct-systems-web/route";
import { module as families } from "../families/route";
import type { TypedRoute } from "@pe/web-kernel/route/typed-route";
import { handle } from "@pe/agent-contracts/handle";
import { publicationSource } from "../host/publication-source";
import { hostEventSource } from "../host/event-source.test-support";
import { fixtureTimeline } from "../shell/fixture-work-door";
import { builtinEnrollments } from "../../../host/src/builtin-enrollment";
import savedNetwork from "@pe/ducts-contract/fixtures/synthetic-snapshot.json";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Layer, Scope, Exit } from "effect";
import { admittedBuiltinsLayer } from "../../../host/src/admitted-builtins";
import { HttpRouter } from "effect/http";
import { RouteWorkspace } from "@pe/runtime";
import { bindWork, readingKey, type ReadingRequest } from "@pe/agent-contracts";
import { withInvocationContext } from "@pe/runtime/context";
import {
  settle,
  captureStore,
  detachedBridge,
  sessionView,
  familiesReader,
  testHostInputs,
  journalAt,
  callRouteOver,
} from "../../../host/tests/effect-test";
import { sdkSessions } from "../../../host/tests/native-receipt-fixture";
import { fileRouteDocumentStore } from "../../../host/src/route-document-store";
import { nativeReadRoot } from "../../../host/src/app";
import { RevitBridge } from "@pe/host-internal/bridge";
import { hostOwnership } from "../../../host/src/host-ownership";
import { RequestIdentity, admittedRequestIdentity } from "@pe/host-internal/request-identity";
import { NodeServices, NodeHttpClient } from "../../../host/tests/family-attach-host.fixture";

const trace = z.array(z.object({ name: z.string(), args: z.unknown() }));

test("JZ Plan route switch: Ducts reads preserve the Fans seal; changed Work stales review", async () => {
  let nativeGeneration = "incarnation:24";
  const systemRoster = { ...roster, systems: roster.systems.slice(0, 1) };
  const j = await journey({
    roster: systemRoster,
    snapshot: { ...snapshot, systems: systemRoster.systems },
    freshness: () => nativeGeneration,
  });
  const { Stream, streams } = hostEventSource(j.host.request);
  // The read invalidations the tab's one stream is watching now, as the host was told.
  const watched = new Set<string>();
  let mounted: ReturnType<typeof mountTypedRoute> | undefined;
  let held: ReturnType<typeof gate> | undefined;
  vi.stubGlobal("window", {
    location: { href: "http://host/", origin: "http://host", search: "" },
  });
  vi.stubGlobal("EventSource", Stream);
  // The stream's keys travel by POST to the same host handler the stream reads.
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (new URL(url).pathname !== "/pe/resource-subscriptions") return realFetch(url, init);
    const body = JSON.parse(String(init!.body)) as { add: ReadingRequest[]; remove: string[] };
    for (const request of body.add)
      if (request.kind === "publication") watched.add(readingKey(request));
    for (const key of body.remove) watched.delete(key);
    return j.host.request(new Request(url, init));
  });
  try {
    await j.ready();
    const source = publicationSource({
      read: (ctx, publication, release) =>
        j.host.send(
          publication.generation,
          (ctx.args as { fan: string[] }).fan,
          undefined,
          publication.subscription,
          release,
        ),
    });
    const row = valueOf(j.mount.value(fans.spec.reads!.roster)).rows.find(
      (row: { mark: string }) => row.mark === "MUAS-1",
    )!;
    for (const route of ["fans", "duct-systems"])
      expect(
        (
          await j.host.workspace.start(
            bindWork(route, fixtureDocumentKey(path)),
            {},
            { kind: "human", via: "local" },
          )
        ).ok,
      ).toBe(true);
    const work = createWorkFeedClient(
      { subscribe: observeResources(j.host.workspace), dirty() {} },
      {
        write: (key, write) =>
          j.host.workspace.write(
            key,
            key.route,
            { kind: "human", via: "local" },
            write,
            async () => [],
          ),
        // Native preview is recorded; publications and Work use the real host graph.
        submit: async (command) =>
          actionReceiptSchema.parse({
            ...command,
            state: "succeeded",
            steps: [],
            prepared: { state: "unprepared" },
            recovery: [],
            caller: { kind: "human", via: "local" },
            basis: null,
            startedAt: new Date().toISOString(),
            result: {
              previewOnly: true,
              takenAt: "2026-11-07T00:00:00Z",
              seal: {
                caller: { kind: "human", via: "local" },
                requestHash: "sealed",
                work: { handle: command.input.work },
                documentMark: {
                  key: ref,
                  fence: fixtureFence({ openId: "model" }),
                  observedSince: 1,
                  changedAt: 10,
                },
                incarnation: {},
                dependencies: "exact",
              },
              response: {
                writes: [
                  {
                    id: row.unitId,
                    kind: "equipment-flow",
                    outcome: "planned",
                    before: "880 cfm",
                    after: "925 cfm",
                  },
                ],
                counts: { planned: 1, written: 0, refused: 0, unchanged: 0 },
              },
            },
          }),
      },
    );
    const fingerprint = workFingerprintSchema.parse(
      `builtin-closure:${builtinEnrollments.find((e) => e.routeKey === "fans")!.closure.fingerprint}`,
    );
    mounted = mountTypedRoute(
      fans,
      {
        ...j.input,
        address: testAddress({
          fan: JSON.stringify({ kind: "ids", ids: [stableFanKey(row)] }),
        }),
      },
      fingerprint,
      { work, sources: { "fans.calc": source }, timeline: fixtureTimeline(j.host.workspace) },
    );
    mounted.subscribe(() => {});
    await vi.waitFor(
      () => {
        expect(mounted?.value().state).toBe("ready");
        expect(mounted?.urlCurrent()).toBe(true);
      },
      { timeout: 20_000 },
    );
    // One stream for the tab, carrying each read's invalidation as a key.
    await vi.waitFor(() => expect(watched.size).toBeGreaterThan(0));
    expect(streams.size).toBe(1);
    const before = valueOf(mounted.value());
    held = j.host.holdNative();
    j.host.changed();
    await held.entered.promise;
    expect(
      mounted.value(),
      "H05: a host dirty event immediately withdraws current authority",
    ).toMatchObject({ state: expect.stringMatching(/^(refreshing|stale)$/), value: before });
    held.release.resolve();
    await vi.waitFor(() => expect(mounted!.value().state === "ready").toBe(true), {
      timeout: 20_000,
    });
    await vi.waitFor(() =>
      expect(mounted!.work(), mounted!.problem() ?? "Work ready").not.toBeNull(),
    );
    const key = mounted.work()!.handle.key;
    const staged = await j.host.workspace.apply(
      key,
      "fans",
      { kind: "human", via: "local" },
      [
        {
          path: ["writeIntent"],
          value: { edit: { value: { walk: { unitId: row.unitId, portIndex: row.portIndex } } } },
        },
        {
          path: ["equipmentFlows", elementSubject(row), "edit"],
          value: { value: 925, ref: "test" },
        },
      ],
      mounted.work()!.revision,
    );
    expect(staged.ok).toBe(true);
    mounted.refresh();
    await vi.waitFor(() => expect(mounted!.value().state === "ready").toBe(true), {
      timeout: 20_000,
    });
    await planned(mounted.verb("losses")).plan();
    expect(mounted.review("losses")).toMatchObject({ stale: false, preview: expect.anything() });
    const sealed = mounted.value().publication!;
    // Reopening a source creates a new subscription/consumption, as on page reload.
    mounted.refresh();
    await vi.waitFor(() => expect(mounted!.value().state === "ready").toBe(true), {
      timeout: 20_000,
    });
    expect(mounted.value().publication!.inputs).not.toBe(sealed.inputs);
    expect(mounted.value().publication!.data).toEqual(sealed.data);
    expect(
      mounted.review("losses"),
      "identical sealed inputs remain Apply-eligible after reconnect",
    ).toMatchObject({ stale: false, preview: expect.anything() });
    expect(mounted.writeRefusal()).toBeNull();
    mounted.release();
    await vi.waitFor(() => expect(watched.size, "B05: hiding releases the read's watch").toBe(0));
    mounted.subscribe(() => {});
    await vi.waitFor(() => expect(mounted!.value().state === "ready").toBe(true), {
      timeout: 20_000,
    });
    expect(
      mounted.review("losses"),
      "show reacquires identical inputs without retiring the Plan",
    ).toMatchObject({ stale: false, preview: expect.anything() });
    expect(mounted.writeRefusal()).toBeNull();
    mounted.release();
    const definitions = { ductsPricing, ductsNetwork, ductsOverview };
    const unregister = registeredReads.register(
      Object.fromEntries(
        Object.entries(definitions).filter(([, read]) => !registeredReads.reads.has(read.name)),
      ),
    );
    const sources = Object.fromEntries(
      Object.values(definitions).map((definition) => [
        definition.name,
        publicationSource({
          async read(ctx, publication, release) {
            const response = await j.host.probe({
              read: definition.name,
              ...publication,
              release,
              args: { target: ref, ...(ctx.args as object) },
            });
            expect(response.ok, await response.clone().text()).toBe(true);
            return valueReadResponse.parse(await response.json());
          },
        }),
      ]),
    );
    const ductMount = mountTypedRoute(
      ducts,
      {
        ...j.input,
        address: testAddress({}),
      },
      workFingerprintSchema.parse(
        `builtin-closure:${builtinEnrollments.find((e) => e.routeKey === "duct-systems")!.closure.fingerprint}`,
      ),
      { work, sources, timeline: fixtureTimeline(j.host.workspace) },
    );
    try {
      await ductMount.whenReady();
      const system = valueOf(ductMount.value(ducts.spec.reads!.roster)).rows[0]!.name;
      ductMount.page.subject({ kind: "ids", ids: [systemCode(system)] });
      await ductMount.whenReady();
      expect(valueOf(ductMount.value()).network.systemReads.completed).toEqual([
        systemRoster.systems[0]!.id,
      ]);
    } finally {
      ductMount.dispose();
      unregister();
    }
    // The Driver recording has identical native content at admission generations :24 and :31.
    nativeGeneration = "incarnation:31";
    mounted.subscribe(() => {});
    await vi.waitFor(() => expect(mounted!.value().state === "ready").toBe(true), {
      timeout: 20_000,
    });
    expect(mounted.value().publication!.data).toEqual(sealed.data);
    expect(
      mounted.review("losses"),
      "return from a Ducts read preserves the sealed Plan",
    ).toMatchObject({ stale: false, preview: expect.anything() });
    expect(mounted.writeRefusal()).toBeNull();
    const changed = await j.host.workspace.apply(
      key,
      "fans",
      { kind: "human", via: "local" },
      [
        {
          path: ["equipmentFlows", elementSubject(row), "edit"],
          value: { value: 950, ref: "test" },
        }, // amendment 1 item 4: airflow is a plain number, evidence rides on `ref`
      ],
      mounted.work()!.revision,
    );
    expect(changed.ok).toBe(true);
    mounted.refresh();
    await vi.waitFor(() => expect(mounted!.value().state === "ready").toBe(true), {
      timeout: 20_000,
    });
    expect(mounted.review("losses")).toMatchObject({ stale: true, rows: [], cells: [] });
    await expect(planned(mounted.verb("losses")).apply()).rejects.toThrow(/stale/i);
    mounted.dispose();
    await vi.waitFor(() => expect(watched.size, "H05: disposal closes watched inputs").toBe(0));
    expect(streams.size, "a tab never holds more than its one stream").toBeLessThanOrEqual(1);
  } finally {
    held?.release.resolve();
    mounted?.dispose();
    streams.forEach((stream) => stream.close());
    vi.unstubAllGlobals();
    await j.close();
  }
}, 60_000);

test("JM H02/B05 select a Fan whose native walk is malformed and inspect the refusal", async () => {
  const malformed = structuredClone(snapshot);
  // Recorded malformed native JSON is the trust boundary, never a substituted product decoder.
  Reflect.set(malformed, "nodes", "not a node collection");
  const j = await journey({ snapshot: malformed });
  try {
    await j.ready();
    const before = valueOf(j.mount.value());
    const roster = valueOf(j.mount.value(fans.spec.reads!.roster)).rows;
    const row = roster.find((row: { mark: string }) => row.mark === "MUAS-1")!;
    j.mount.page.subject({ kind: "ids", ids: [stableFanKey(row)] });
    await vi.waitFor(() =>
      expect(
        j.mount.value(),
        "H02: malformed native output cannot become current data",
      ).toMatchObject({ state: expect.stringMatching(/^(stale|refused)$/) }),
    );
    expect(valueOf(j.mount.value()), "B05: the last admitted Value survives").toEqual(before);
    const refused = j.mount.value();
    expect(
      refused.state !== "ready" && refusalOf(refused),
      "B05: failure gives human recovery words",
    ).not.toMatch(/invalid_type|expected.*array|ZodError/);
  } finally {
    await j.close();
  }
}, 60_000);

// HTTP publications and file Work are real; only native inputs and the address port are recorded.
async function journey(recorded: Parameters<typeof fixture>[1] = {}) {
  const host = await fixture(true, recorded);
  // The HTTP fixture acquires its workspace lazily; construct feeds only after acquisition.
  await host.send(0, []);
  let generation = 0;
  let hold: ReturnType<typeof gate> | undefined;
  const pending = new Set<Promise<void>>();
  const source: UseSource = {
    kind: "use",
    open(ctx, deliver) {
      const delayed = hold;
      hold = undefined;
      const task = host
        .send(++generation, (ctx.args as { fan: string[] }).fan, delayed, `jx-${generation}`)
        .then((packet) => {
          deliver({ kind: "complete", value: packet, revision: packet.version });
        })
        .catch((error) => deliver({ kind: "failure", error }));
      pending.add(task);
      void task.finally(() => pending.delete(task));
      return () => {};
    },
  };
  const work = createWorkFeedClient(
    { subscribe: observeResources(host.workspace), dirty() {} },
    {
      write: (key, write) =>
        host.workspace.write(
          key,
          key.route,
          { kind: "human", via: "local" },
          write,
          async () => [],
        ),
      submit: () => {
        throw Error("Unexpected native action in read journey");
      },
    },
  );
  let search = new URLSearchParams();
  const input = {
    admission: testAdmission,
    target: {
      kind: "document" as const,
      key: fixtureDocumentKey(path),
      fence: fixtureFence({ openId: "model" }),
    },
    fixture: null,
    work: { address: path },
    address: withTestHistory({
      read: () => new URLSearchParams(search),
      patch: (fields) => {
        const next = patched(new URLSearchParams(search), fields);
        search = new URLSearchParams(next);
      },
      view: (view) => {
        const next = withView(new URLSearchParams(search), view);
        search = new URLSearchParams(next);
      },
      subscribe: () => () => {},
    }),
    custody: { current: () => true },
  };
  const fingerprint = workFingerprintSchema.parse(
    `builtin-closure:${builtinEnrollments.find((entry) => entry.routeKey === "fans")!.closure.fingerprint}`,
  );
  const mount = mountTypedRoute(fans, input, fingerprint, {
    work,
    timeline: fixtureTimeline(host.workspace),
    sources: { "fans.calc": source },
  });
  const stop = mount.subscribe(() => {});
  const ready = () => mount.whenReady();
  return {
    host,
    mount,
    input,
    fingerprint,
    work,
    source,
    ready,
    delay() {
      hold = gate();
      return hold;
    },
    async close() {
      hold?.release.resolve();
      stop();
      mount.dispose();
      await Promise.allSettled([...pending]);
      await host.close();
    },
  };
}

test("JX1 compare named Fans and shared-fan Duct systems, clear scope, then close the document", async () => {
  const j = await journey();
  try {
    await j.ready();
    const roster = (await j.host.send(100, [])).value!.data.rows;
    const chosen = ["MUAS-1", "FC-23"].map((mark) => roster.find((row) => row.mark === mark)!);
    const ids = chosen.map(stableFanKey);
    for (const [index, id] of ids.entries()) {
      j.mount.page.subject({ kind: "ids", ids: [id] });
      await j.ready();
      expect(
        j.mount.subjectState({}),
        "B03: subject identity is presented by its fan name",
      ).toMatchObject({ ready: true, label: expect.stringContaining(chosen[index]!.mark!) });
    }
    j.mount.page.subject({ kind: "ids", ids });
    await j.ready();
    const packet = await j.host.send(101, ids);
    const data = packet.value!.data;
    expect(data.opened, "H23: each selected fan has its own engineering answer").toHaveLength(2);
    for (const row of chosen) {
      const open = data.opened!.find(
        (value) =>
          value.overview.fan?.unitId === row.unitId &&
          value.overview.fan.portIndex === row.portIndex,
      )!;
      expect(open, "H23: the answer retains the selected fan identity").toBeDefined();
      expect(
        data.rows.find(
          (value) => value.uniqueId === row.uniqueId && value.portIndex === row.portIndex,
        ),
        "H23: published pressure belongs to that fan's overview",
      ).toMatchObject({
        requiredEspInWg: open.overview.totals?.requiredEspInWg ?? null,
        complete: open.overview.claim?.kind === "complete",
      });
      expect(open.overview.basis, "H23: engineering answer retains its provenance").toBeTruthy();
    }
    expect(packet.value!.coverage.unknown, "H23: selected scope reports its coverage").toEqual([]);
    const native = trace.parse(packet.value!.trace).filter((entry) => entry.name === "native");
    expect(
      native.some((entry) => JSON.stringify(entry.args).includes("parameter-identities")),
      "H15: fan reads do not discover unused ESP options",
    ).toBe(false);
    j.mount.page.subject({ kind: "ids", ids: [] });
    await j.ready();
    const empty = await j.host.send(102, []);
    expect(
      empty.value!.data.opened,
      "H23: unread scope does not invent engineering answers",
    ).toEqual([]);
    expect(
      trace
        .parse(empty.value!.trace)
        .filter((entry) => entry.name === "native")
        .every((entry) => !JSON.stringify(entry.args).includes("parameter-identities")),
      "H15: empty discovery never dispatches",
    ).toBe(true);
    expect(j.mount.page.read().fan, "B03: none stays explicit").toEqual({ kind: "ids", ids: [] });
  } finally {
    await j.close();
  }
  await compareSystemAnswers();
  await closeDocumentLifetime();
}, 60_000);

test("JX2 retain the pane through waiting, a refused subject, hiding and returning", async () => {
  const malformed = structuredClone(snapshot);
  Reflect.set(malformed, "nodes", "not a node collection");
  const j = await journey({ snapshot: malformed });
  let held: ReturnType<typeof gate> | undefined;
  try {
    await j.ready();
    const old = valueOf(j.mount.value());
    held = j.delay();
    j.mount.refresh();
    await held.entered.promise;
    expect(
      j.mount.value(),
      "B05: waiting retains the answer and admits it is pending",
    ).toMatchObject({ state: "refreshing", value: old });
    held.release.resolve();
    await j.ready();
    const retained = valueOf(j.mount.value());
    const roster = valueOf(j.mount.value(fans.spec.reads!.roster)).rows;
    const row = roster.find((row: { mark: string }) => row.mark === "MUAS-1")!;
    j.mount.page.subject({ kind: "ids", ids: [stableFanKey(row)] });
    await vi.waitFor(() =>
      expect(j.mount.value(), "B05: refusal is honest and preserves the last answer").toMatchObject(
        {
          state: "stale",
          value: retained,
          reason: expect.stringContaining("unavailable"),
        },
      ),
    );
    j.mount.release();
    expect(valueOf(j.mount.value()), "B05: hiding retains the completed answer").toEqual(retained);
    const resume = j.mount.subscribe(() => {});
    try {
      j.mount.page.subject({ kind: "ids", ids: [] });
      await j.ready();
      expect(j.mount.value(), "B05: return can publish an honest current answer").toMatchObject({
        state: "ready",
      });
    } finally {
      resume();
    }
  } finally {
    held?.release.resolve();
    await j.close();
  }
}, 60_000);

test("JX3 open fixture Fans, change scope and attempt a native write without live fallthrough", async () => {
  const j = await journey();
  try {
    await j.ready();
    const calls = j.host.nativeCalls;
    const mounted = mountTypedRoute(fans, { ...j.input, fixture: "layout" }, j.fingerprint, {
      work: j.work,
      sources: { "fans.calc": j.source },
    });
    try {
      mounted.page.subject({ kind: "all" });
      await vi.waitFor(() =>
        expect(
          mounted.value().publication?.origin,
          "H09: fixture publication discloses its origin",
        ).toMatchObject({ kind: "fixture", name: "layout" }),
      );
      expect(
        mounted.verb("losses").refusal,
        "H09: fixture discloses native action refusal",
      ).toMatch(/Fixture/);
      await expect(
        planned(mounted.verb("losses")).plan(),
        "H09: even direct invocation cannot write native",
      ).rejects.toThrow(/Fixture/);
      mounted.page.subject({ kind: "ids", ids: [] });
      await vi.waitFor(() =>
        expect(
          mounted.value().publication,
          "H09: changed scope retains fixture provenance",
        ).toMatchObject({
          origin: { kind: "fixture", name: "layout" },
          coverage: { requested: [] },
        }),
      );
      expect(
        j.host.nativeCalls,
        "H09: fixture selection and attempted write never call native",
      ).toBe(calls);
    } finally {
      mounted.dispose();
    }
    const missing = mountTypedRoute(fans, { ...j.input, fixture: "not-a-fixture" }, j.fingerprint, {
      work: j.work,
      sources: { "fans.calc": j.source },
    });
    try {
      await vi.waitFor(() =>
        expect(
          missing.value(),
          "H09: missing fixture refuses instead of using live inputs",
        ).toMatchObject({
          state: "refused",
          reason: expect.stringContaining("No fixture 'not-a-fixture'"),
        }),
      );
    } finally {
      missing.dispose();
    }
    expect(j.host.nativeCalls, "H09: missing fixture never dispatches native").toBe(calls);
  } finally {
    await j.close();
  }
}, 60_000);

async function compareSystemAnswers() {
  // Existing native-shaped purpose capture, with the same shared-fan variant as system-list.test.ts.
  const snapshot = nativeResponseSchema("ducts.snapshot.walk").parse({
    ...savedNetwork,
    vocabulary: VOCABULARY,
  });
  for (const element of [...snapshot.nodes, ...snapshot.segments])
    element.uniqueId ||= `jx-native-${element.id}`;
  // The saved capture's unit connector reads `bidirectional`, so the roster finds no fan port and both
  // systems read "Rule a fan to price this system". H23 is about a fan two systems share: give it one.
  for (const node of snapshot.nodes)
    if (node.kind === "equipment") for (const port of node.connectors) port.direction = "out";
  snapshot.groups[0]!.systemNames.push("SA 2");
  snapshot.systems.push({ ...snapshot.systems[0]!, id: 501, name: "SA 2" });
  for (const element of [...snapshot.nodes, ...snapshot.segments])
    if ([12, 22, 31].includes(element.id)) element.systemName = "SA 2";
  const roster = {
    ...snapshot,
    groups: [],
    segments: [],
    flows: [],
    nodes: snapshot.nodes.filter((node) => node.kind === "equipment"),
  };
  const host = await fixture(false, { snapshot, roster });
  await host.send(0, []);
  const definitions = { ductsPricing, ductsNetwork, ductsOverview };
  const unregister = registeredReads.register(
    Object.fromEntries(
      Object.entries(definitions).filter(
        ([, definition]) => !registeredReads.reads.has(definition.name),
      ),
    ),
  );
  let generation = 0;
  const sources = Object.fromEntries(
    Object.values(definitions).map((definition) => [
      definition.name,
      {
        kind: "use" as const,
        open(ctx, deliver) {
          return host
            .probe({
              read: definition.name,
              subscription: `jx-ducts-${++generation}`,
              generation,
              args: { target: ref, ...(ctx.args as object) },
            })
            .then(async (response) => {
              if (!response.ok) throw Error(await response.text());
              const packet = valueReadResponse.parse(await response.json());
              deliver({ kind: "complete", value: packet, revision: packet.version });
            })
            .catch((error) => deliver({ kind: "failure", error }));
        },
      } satisfies UseSource,
    ]),
  );
  const work = createWorkFeedClient(
    { subscribe: observeResources(host.workspace), dirty() {} },
    {
      write: (key, write) =>
        host.workspace.write(
          key,
          key.route,
          { kind: "human", via: "local" },
          write,
          async () => [],
        ),
      submit: () => {
        throw Error("Read journey has no native writes");
      },
    },
  );
  const mount = mountTypedRoute(
    ducts,
    {
      admission: testAdmission,
      target: {
        kind: "document",
        key: fixtureDocumentKey(path),
        fence: fixtureFence({ openId: "model" }),
      },
      fixture: null,
      work: { address: path },
      custody: { current: () => true },
      address: testAddress({}),
    },
    workFingerprintSchema.parse(`builtin-closure:${"a".repeat(64)}`),
    { work, sources, timeline: fixtureTimeline(host.workspace) },
  );
  try {
    await vi.waitFor(() => expect(mount.value(ducts.spec.reads?.roster).state).toBe("ready"), {
      timeout: 20_000,
    });
    const staged = await host.workspace.apply(
      { route: "fans", binding: "document", target: fixtureDocumentKey(path) },
      "fans",
      { kind: "human", via: "local" },
      [
        ...[30, 31].map((id, i) => ({
          path: [
            "terminalDrops",
            elementSubject(snapshot.nodes.find((node) => node.id === id)!),
            "edit",
          ],
          value: { value: { inWg: i ? 0.35 : 0.05 } },
        })),
        // Stated drops price refused fitting losses; P-107 (A) preserves any rule-priced Cs.
        ...[21, 22].map((id) => ({
          path: [
            "componentDrops",
            elementSubject(snapshot.nodes.find((node) => node.id === id)!),
            "edit",
          ],
          value: { value: { inWg: 0.01 } },
        })),
      ],
      0,
    );
    expect(staged.ok).toBe(true);
    mount.page.subject({ kind: "ids", ids: snapshot.systems.map(({ name }) => systemCode(name)) });
    await vi.waitFor(
      () =>
        expect(
          mount.value(),
          `H23: both systems publish a current host Value: ${JSON.stringify(mount.value())}`,
        ).toMatchObject({ state: "ready" }),
      { timeout: 20_000 },
    );
    const result = ductsPricingData.parse(valueOf(mount.value()));
    const first = result.analysis.systems.find((row) => row.name === "SA 1")!;
    const second = result.analysis.systems.find((row) => row.name === "SA 2")!;
    expect(
      result.calcs.map((calc) => calc.fan.unitId),
      "H23: the shared fan has one calc",
    ).toEqual([1]);
    expect(
      second.total,
      "H23: the second system reads its own worst run on the fan's calc",
    ).toBeGreaterThan(0.35);
    // RULES.md P-107 (A): 822ca517 added the typed Cs fallback; eeb8ea21 restricted it to
    // refused legs and disclosed it. The refused straight Cs at 22 takes the typed drop,
    // with disclosure. SA 1 prices its own run through that tap, including its own terminal.
    expect(first.total, "H23: SA 1 prices its own run").toBeCloseTo(0.0778, 4);
    expect(
      first.total,
      "H23: sharing a fan does not copy the other system's pressure",
    ).toBeLessThan(second.total!);
    expect(
      result.calcs[0]!.legs["10:1>2"]!.lossSource.ref,
      "H23: SA 1 discloses the typed substitution for the refused straight leg at 22",
    ).toContain("typed drop from 22 (Cs refused: SD5-9 Cs is not loaded); Work:0");
    expect(
      [first.fanless, second.fanless],
      "H23: both systems are reached by the fan's calc",
    ).toEqual([false, false]);
    expect(
      second.split!.rows.some((row) => row.id === 31),
      "H23: second system retains its own terminal",
    ).toBe(true);
    expect(
      second.split!.rows.some((row) => row.id === 30),
      "H23: second system excludes the first terminal",
    ).toBe(false);
    expect(
      result.survey.flows["30"]?.source,
      "H23: terminal flow retains its provenance",
    ).toBeTruthy();
    expect(
      result.network.systemReads.missing,
      "H23: requested system coverage is explicit",
    ).toEqual([]);
    mount.page.subject({ kind: "ids", ids: [] });
    await vi.waitFor(
      () => expect(mount.value(ducts.spec.reads!.network).state === "ready").toBe(true),
      { timeout: 20_000 },
    );
    const unread = ductsNetworkData.parse(valueOf(mount.value(ducts.spec.reads!.network)));
    expect(unread.systemReads.completed, "H23: none reads no systems").toEqual([]);
    // SubjectRef Work outside this acquisition cannot become current pricing or complete zeros.
    await vi.waitFor(() =>
      expect(mount.value()).toMatchObject({
        state: expect.stringMatching(/^(stale|refused)$/),
        reason: expect.stringContaining("Work subject is absent from the acquisition"),
      }),
    );
    const unpriced = ductsOverviewData.parse(valueOf(mount.value(ducts.spec.reads!.roster)));
    expect(
      unpriced.rows.every((row) => row.total === null),
      "H23: unread systems retain unknown pressure, never complete zeros",
    ).toBe(true);
  } finally {
    mount.dispose();
    unregister();
    await host.close();
  }
}

async function closeDocumentLifetime() {
  let open = true;
  const host = await fixture(false, {
    document: (requested) =>
      open && requested === ref
        ? Effect.succeed({
            key: fixtureDocumentKey(path),
            session: "spike",
            fence: fixtureFence({ openId: "model" }),
            address: path,
          })
        : Effect.fail(
            new InvalidRead({
              message: "Document lifetime is closed or unknown",
              status: 409,
              problem: "target.closed",
            }),
          ),
  });
  const unregister = registeredReads.register(
    registeredReads.reads.has(fansCalc.name) ? {} : { fansCalc },
  );
  const read = (target: unknown) =>
    host.probe({
      read: "fans.calc",
      subscription: "jx-lifetime",
      generation: 1,
      args: { target, fan: [], calcPath: "" },
    });
  try {
    expect((await read(ref)).status, "H17: the resolved document lifetime is readable").toBe(200);
    const calls = host.nativeCalls;
    open = false;
    host.changed();
    for (const target of [ref, fixtureDocumentKey("spike/unknown")]) {
      const response = await read(target);
      const body = await response.json();
      expect(
        response.ok && body.state === "current",
        `H17: closed and replacement lifetimes refuse: ${JSON.stringify(body)}`,
      ).toBe(false);
      expect(host.nativeCalls, "H17: an invalid lifetime dispatches no native read").toBe(calls);
    }
  } finally {
    unregister();
    await host.close();
  }
}

test("JX4 Families apply readback cannot overwrite a newer manual read or certify an unread family", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jx-families-"));
  const act = { key: fixtureDocumentKey(path), fence: fixtureFence({ openId: "open-a" }) };
  const key = bindWork("families", act.key);
  const workspace = new RouteWorkspace({
    publicationActor: () => ({ kind: "human", via: "local" }),
    registrations: [],
    store: fileRouteDocumentStore(stateFixture(join(dir, "work"))),
  });
  const admissionScope = Scope.makeUnsafe();
  await settle(Layer.buildWithScope(admittedBuiltinsLayer(workspace), admissionScope));
  const filter = {
    categoryNames: ["Air Terminals"],
    familyNames: [],
    placementScope: "AllLoaded" as const,
  };
  await workspace.view(key, "families");
  await workspace.apply(
    key,
    "families",
    { kind: "human", via: "local" },
    [{ path: ["scope", "edit"], value: { value: filter } }],
    0,
  );
  const captures = captureStore(join(dir, "captures"));
  const family = {
    familyId: 1,
    familyUniqueId: "uid-1",
    familyName: "Diffuser",
    categoryName: "Air Terminals",
    typeNames: ["24x24"],
    parameters: [],
    issues: [],
    isPartial: false,
    placedInstanceCount: 0,
  };
  const observed = {
    families: [family],
    issues: [],
    page: { totalCount: 1, returnedCount: 1, isTruncated: false },
  };
  let hold: ReturnType<typeof gate> | undefined;
  let broken = false;
  let malformedOutput = false;
  const bridge = detachedBridge({
    list: Effect.sync(() => [
      sessionView({
        sessionId: "session-a",
        connected: true,
        processId: 42,
        processStartUtcUnixMs: 1000,
        lane: hostOwnership.lane,
        sourceRoot: hostOwnership.sourceRoot,
        serviceName: hostOwnership.serviceName,
        state: {
          openDocuments: [
            {
              openId: "open-a",
              ...act,
              address: path,
              title: "Families.rvt",
              isFamilyDocument: false,
            },
          ],
        },
      }),
    ]),
    invoke: (operation: string, raw: any) =>
      Effect.promise(async () => {
        let value: unknown;
        if (operation === "host.ops.catalog")
          value = {
            operations: [
              {
                key: "revit.matrix.loaded-families",
                intent: "Read",
                needs: "project-document",
                subject: "None",
                touches: "Metadata",
                effect: "Read",
                cardinality: "One",
                costTier: "Cheap",
              },
            ],
          };
        else if (operation === "revit.catalog.loaded-families")
          value = {
            summary: { truncated: false },
            families: [{ ...family, typeCount: 1, types: [{ typeId: 11, typeName: "24x24" }] }],
            issues: [],
          };
        else if (operation === "families.plan")
          value = {
            diagnostics: [],
            families: [
              {
                familyId: 1,
                familyName: "Diffuser",
                planHash: "jx-plan",
                changes: [],
                runEffects: ["Set Model"],
                refusals: [],
                warnings: [],
              },
            ],
          };
        else if (operation === "families.apply")
          value = {
            diagnostics: [],
            receipts: [
              {
                familyId: 1,
                familyName: "Diffuser",
                success: true,
                converged: true,
                residue: [],
                errors: [],
              },
            ],
          };
        else if (operation === "revit.matrix.loaded-families") {
          if (raw.phase === "Prepare")
            value = {
              families: [],
              issues: [],
              source: {
                families: [{ ...family, typeCount: 1, types: [] }],
                revitVersion: "2025",
                version: "v1",
                copyRefusal: "Recorded input",
              },
            };
          else if (raw.phase === "Extract")
            value = { families: [family], issues: [], elapsedMs: 1 };
          else {
            const paused = hold;
            hold = undefined;
            if (paused) {
              paused.entered.resolve();
              await paused.release.promise;
            }
            value = malformedOutput
              ? { families: "malformed native result" }
              : broken
                ? {
                    ...observed,
                    families: [
                      {
                        ...family,
                        isPartial: true,
                        issues: [
                          {
                            code: "CollectorError",
                            severity: "Error",
                            message: "values unreadable",
                          },
                        ],
                      },
                    ],
                  }
                : observed;
          }
        } else throw Error(`Unexpected native input ${operation}`);
        return { target: { session: "session-a", document: null }, value };
      }),
  });
  const journal = journalAt(join(dir, "actions.jsonl"), Date.now);
  const web = HttpRouter.toWebHandler(
    callRouteOver(
      journal,
      captures,
      { sdk: sdkSessions, workspace, podsRoot: dir },
      { families: await familiesReader() },
    ).pipe(
      nativeReadRoot(),
      Layer.provide(testHostInputs),
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(RevitBridge, bridge),
          NodeServices.layer,
          NodeHttpClient.layerUndici,
        ),
      ),
    ),
    { disableLogger: true },
  );
  const caller = { kind: "human" as const, via: "local" as const };
  const invoke = async (command: string, extra = {}) => {
    const id = crypto.randomUUID();
    const work = (await workspace.view(key, "families"))!.handle;
    const response = await withInvocationContext({ caller }, () =>
      web.handler(
        new Request("http://host/actions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id,
            key: command,
            target: { kind: "document", ...act },
            input: { work, ...extra },
          }),
        }),
        Context.make(RequestIdentity, admittedRequestIdentity(caller, {})),
      ),
    );
    expect(response.ok, await response.clone().text()).toBe(true);
    return journal.wait(id);
  };
  const apply = () => invoke("families.apply");
  let paused: ReturnType<typeof gate> | undefined;
  try {
    expect((await invoke("families.read", { readId: crypto.randomUUID() })).state).toBe(
      "succeeded",
    );
    const current = (await workspace.view(key, "families"))!;
    expect(
      await workspace.apply(
        key,
        "families",
        { kind: "human", via: "local" },
        [
          {
            path: ["writeIntent", "families.apply", "edit"],
            value: {
              value: {
                source: {
                  path: "settings/family/patch.json",
                  content: JSON.stringify({ family: { name: "Diffuser" } }),
                },
              },
            },
          },
        ],
        current.revision,
      ),
    ).toMatchObject({ ok: true });
    const preview = await invoke("families.apply.preview");
    expect(preview, JSON.stringify(preview)).toMatchObject({ state: "succeeded" });
    hold = paused = gate();
    const applying = apply();
    await Promise.race([
      paused.entered.promise,
      applying.then((row) => {
        throw Error(`Apply never reached readback: ${JSON.stringify(row)}`);
      }),
    ]);
    const manual = await invoke("families.read", { readId: crypto.randomUUID() });
    expect(manual.state).toBe("succeeded");
    const latest = await captures.latestFamilies(key);
    paused.release.resolve();
    const stale = await applying;
    expect(
      stale,
      "H34: the applied action reports stale targeted verification instead of replacing manual evidence",
    ).toMatchObject({
      state: "succeeded",
      result: expect.objectContaining({
        readbackError: expect.stringContaining("newer Families reading"),
      }),
    });
    expect(
      (await captures.latestFamilies(key))?.id,
      "H34: manual read stays the latest completed result",
    ).toBe(latest!.id);
    broken = true;
    expect((await invoke("families.apply.preview")).state).toBe("succeeded");
    const refused = await apply();
    expect(
      refused,
      "H34: a refused family batch cannot certify complete targeted coverage",
    ).toMatchObject({
      state: "succeeded",
      result: expect.objectContaining({ readbackError: expect.stringContaining("completely") }),
    });
    expect(
      (await captures.latestFamilies(key))?.id,
      "H34: failed verification retains the completed result",
    ).toBe(latest!.id);
    broken = false;
    const door = createWorkFeedClient(
      { subscribe: observeResources(workspace), dirty() {} },
      {
        write: (key, write) =>
          workspace.write(key, key.route, { kind: "human", via: "local" }, write, async () => []),
        submit: async (command) => {
          const response = await withInvocationContext({ caller }, () =>
            web.handler(
              new Request("http://host/actions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(command),
              }),
              Context.make(RequestIdentity, admittedRequestIdentity(caller, {})),
            ),
          );
          expect(response.ok, await response.clone().text()).toBe(true);
          return journal.wait(command.id);
        },
      },
    );
    const module: TypedRoute = {
      ...families,
      spec: {
        ...families.spec,
        core: undefined,
        band: ["read"],
        verbs: {
          read: {
            handle: handle("families.read"),
            label: "Read Families",
            input: ({ work }) => ({ work, readId: crypto.randomUUID() }),
          },
        },
      },
    };
    const mounted = mountTypedRoute(
      module,
      {
        admission: testAdmission,
        target: { kind: "document", ...act },
        fixture: null,
        work: { address: path },
        address: withTestHistory(),
        custody: { current: () => true },
      },
      workFingerprintSchema.parse(
        `builtin-closure:${builtinEnrollments.find((entry) => entry.routeKey === "families")!.closure.fingerprint}`,
      ),
      { work: door },
    );
    try {
      mounted.subscribe(() => {});
      await vi.waitFor(() =>
        expect(mounted.owner()?.ready, mounted.problem() ?? "Families owner pending").toBe(true),
      );
      hold = paused = gate();
      const reading = direct(mounted.verb("read")).run();
      await Promise.race([
        paused.entered.promise,
        reading.then(() => {
          throw Error("Families read never reached its held native boundary");
        }),
      ]);
      paused.release.resolve();
      // The browser holds no command schema (K2): the host decoded this result, and it arrives as sent.
      expect(await reading, "H03: the submitted read answers with its own result").toMatchObject({
        id: expect.any(String),
      });
      const completed = await captures.latestFamilies(key);
      malformedOutput = true;
      await expect(
        direct(mounted.verb("read")).run(),
        "H02/H03: malformed native output is a refused action, never a typed success",
      ).rejects.toThrow();
      expect(
        (await captures.latestFamilies(key))?.id,
        "H03: failed native decoding preserves the completed observation",
      ).toBe(completed!.id);
      expect(
        mounted.verb("read").failure,
        "H03: the typed action exposes its durable refusal",
      ).toBeTruthy();
    } finally {
      mounted.dispose();
    }
  } finally {
    paused?.release.resolve();
    await journal.close();
    await web.dispose();
    await settle(Scope.close(admissionScope, Exit.void));
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);
test("JZ H19 wait beyond the browser budget, then inspect queue and conflict refusals without retry", async () => {
  const { HOST_READ_WAIT_S, NATIVE_READ_WAIT_S } = await import("./waits");
  const { nativeFixture } = await import("../../../host/tests/fans/fans-native.fixture.ts");
  const { BridgeError } = await import("@pe/host-internal/bridge");
  const { callRouteOver, detachedBridge, testHostInputs } =
    await import("../../../host/tests/effect-test");
  const { serveRoutes } = await import("../../../host/tests/real-server");
  const { Effect, Layer } = await import("effect");
  const j = await journey();
  let held: ReturnType<typeof gate> | undefined;
  try {
    await j.ready();
    const roster = await j.host.send(100, []);
    const row = roster.value!.data.fans.rows.find((row) => row.mark === "MUAS-1")!;
    held = j.host.holdNative();
    j.mount.page.subject({ kind: "ids", ids: [stableFanKey(row)] });
    await held.entered.promise;
    const calls = j.host.nativeCalls;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await vi.advanceTimersByTimeAsync((Math.max(HOST_READ_WAIT_S, NATIVE_READ_WAIT_S) + 1) * 1000);
    expect(j.host.nativeCalls, "H19: browser waiting does not duplicate native dispatch").toBe(
      calls,
    );
    expect(j.mount.value(), "H19: slow read is still pending").toMatchObject({
      state: expect.stringMatching(/^(reading|refreshing)$/),
    });
    vi.useRealTimers();
    held.release.resolve();
    await j.ready();
    expect(j.mount.value().state === "ready", "H19: original late answer lands").toBe(true);
    const f = await nativeFixture();
    try {
      let attempts = 0;
      const queueJournal = journalAt(`${j.host.dir}/queue.json`, Date.now);
      const server = await serveRoutes(
        callRouteOver(
          queueJournal,
          undefined,
          {},
          {
            dispatch: () => {
              attempts++;
              return Effect.fail(
                new BridgeError("queue refused before send", 423, {
                  notDispatched: true,
                  nativeOutcome: "RefusedQueueUnresponsive",
                }),
              );
            },
          },
        ).pipe(Layer.provide(testHostInputs)),
        detachedBridge(),
      );
      try {
        const response = await fetch(`${server.base}/call`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ key: "pod.list" }),
        });
        expect(response.status).toBe(423);
        expect(await response.json()).toMatchObject({
          nativeOutcome: "RefusedQueueUnresponsive",
          notDispatched: true,
        });
        expect(
          response.headers.get("retry-after"),
          "H19: no blind queue retry instruction",
        ).toBeNull();
        expect(attempts).toBe(1);
      } finally {
        await server.close();
        await queueJournal.close();
      }
      const work = { key: f.key, revision: 0 };
      const changed = await f.saved.apply(
        f.key,
        "duct-systems",
        { kind: "human", via: "local" },
        [{ path: ["writeIntent", "edit"], value: { value: { groups: ["group:g1"] } } }],
        0,
      );
      expect(changed.ok).toBe(true);
      const response = await f.post("/actions", {
        id: "jz-conflict",
        key: "sheet.apply",
        target: f.target,
        input: { work },
      });
      expect(response.ok).toBe(true);
      const receipt = await f.journal.wait("jz-conflict");
      expect(receipt.state, "H19: original stale revision is refused").not.toBe("succeeded");
      expect(f.dispatched, "H19: conflict cannot retry native mutation").toEqual([]);
      expect((await f.journal.list()).filter((row) => row.key === "sheet.apply")).toHaveLength(1);
    } finally {
      await f.close();
    }
  } finally {
    vi.useRealTimers();
    held?.release.resolve();
    await j.close();
  }
}, 60_000);

test("JZ registry publishes fan roster and sheet through the shared read door only", async () => {
  const { fixture, ref } = await import("../../../host/tests/host-read-graph.test-support");
  const f = await fixture(true);
  try {
    let generation = 0;
    const read = async (name: string, args: object) => {
      const response = await f.request(
        new Request("http://host/pe/reads/value", {
          method: "POST",
          body: JSON.stringify({
            read: name,
            args,
            subscription: "jz-registry",
            generation: ++generation,
          }),
        }),
      );
      expect(response.status, await response.clone().text()).toBe(200);
      return response.json();
    };
    const roster = await read("fans.roster", { target: ref });
    const fan = roster.value.data.rows.find((row: { mark: string }) => row.mark === "MUAS-1");
    expect(fan).toBeTruthy();
    const sheet = await read("fans.calc-detail", {
      target: ref,
      mode: "fan",
      unitId: fan.unitId,
      portIndex: fan.portIndex,
    });
    expect(sheet.value.data).toHaveProperty("basis");
    const fans = await read("fans.calc", { target: ref, fan: [], calcPath: "" });
    expect(fans.value.data.rows.length).toBeGreaterThan(0);
    for (const path of retiredReads.paths) {
      const response = await f.request(
        new Request(`http://host${path}`, { method: "POST", body: "{}" }),
      );
      expect(response.status, path).toBe(404);
    }
  } finally {
    await f.close();
  }
}, 60_000);
