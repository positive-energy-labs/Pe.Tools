import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { captureWorkTrace } from "./work-trace.ts";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Exit, Layer, Scope } from "effect";
import { expect, test, vi } from "vite-plus/test";
import { RouteWorkspace } from "@pe/runtime";
import { memberWork, settingsRouteState, type Caller, type WorkKey } from "@pe/agent-contracts";
import { type ActionJournal } from "../src/action-journal.ts";
import { RevitBridge } from "@pe/host-internal/bridge";
import { RevitBridgeFixture as RevitBridgeLive } from "./bridge-layer.fixture.ts";
import { bindCommandRuntime } from "../src/command-registry.ts";
import { bindControl, currentCaller, workActorOf } from "../src/control.ts";
import { fileRouteDocumentStore } from "../src/route-document-store.ts";
import { captureStore, settle, testRegistry, journalAt, testOffer } from "./effect-test.ts";

test.each([
  { later: null, pea: false, crash: true, cut: "legacy" },
  { later: null, pea: false, crash: true, cut: "declaration" },
  { later: null, pea: false, crash: true, cut: null },
  { later: "human", pea: false, crash: true, cut: null },
  { later: null, pea: true, crash: true, cut: null },
  { later: "pea", pea: true, crash: true, cut: null },
  { later: null, pea: false, crash: false, cut: null },
  // A first boot dies at its Work retirement: before the commit, or after it, before the row records it.
  { later: null, pea: false, crash: true, cut: "before" },
  { later: null, pea: false, crash: true, cut: "after" },
  // The attempt's own retirement throws once: no crash, and a healthy boot still drains it.
  { later: null, pea: false, crash: false, cut: "attempt" },
  { later: null, pea: false, crash: false, cut: "later-throw" },
  { later: null, pea: false, crash: true, cut: "later-throw" },
  { later: null, pea: false, crash: true, cut: "partial" },
  { later: null, pea: false, crash: true, cut: "same-path-other-route" },
  // PU-51b: a completion whose result names a path outside its own input discharges nothing there.
  { later: null, pea: false, crash: true, cut: "fulfilled-outside-input" },
] as const)(
  "registered settings.write retires its Work at boot after a crash: %j",
  async ({ later, pea, crash, cut }) => {
    const directory = await mkdtemp(join(tmpdir(), "pe-member-retirement-"));
    const finishTrace = captureWorkTrace();
    const bridgeScope = Scope.makeUnsafe();
    const services = await settle(Layer.buildWithScope(RevitBridgeLive, bridgeScope));
    const bridge = Context.get(services, RevitBridge);
    const captures = captureStore(join(directory, "captures"));
    const runs = testRegistry();
    const run = { thread: "retirement", turn: "original" };
    runs.register(run);
    bindControl({ runs });
    const caller: Caller = pea
      ? { kind: "pea", context: "host-minted", thread: run.thread, run, root: run }
      : { kind: "human", via: "local" };
    const path = join(directory, "journal.jsonl"),
      workDir = join(directory, "work");
    const member = { pod: "design", path: "settings.json" };
    const file = join(directory, "design", member.path);
    const key: WorkKey = {
      binding: "workspace",
      route: "pods",
      target: null,
      work: memberWork(member),
    };
    const owner = journalAt(path, Date.now);
    let restarted: ActionJournal | undefined;
    try {
      await mkdir(join(directory, "design"));
      await writeFile(join(directory, "design", "pod.json"), JSON.stringify({ id: "design" }));
      const original = '{"width":1}';
      await writeFile(file, original);
      const work = new RouteWorkspace({
        publicationActor: () => ({ kind: "human", via: "local" }),
        registrations: [{ spec: settingsRouteState }],
        store: fileRouteDocumentStore(stateFixture(workDir)),
      });
      const observed = await work.publish(
        key,
        "pods",
        [
          {
            path: ["basis"],
            value: {
              member,
              rawContent: original,
              sha256: createHash("sha256").update(original).digest("hex"),
            },
          },
        ],
        0,
      );
      if (!observed.ok) throw Error(JSON.stringify(observed));
      const staged = await work.apply(
        key,
        "pods",
        { kind: "human", via: "local" },
        [
          { path: ["fields", "/width"], value: { edit: { value: 13 } } },
          { path: ["fields", "/height"], value: { edit: { value: 14 } } },
        ],
        observed.revision,
      );
      if (!staged.ok) throw Error(JSON.stringify(staged));
      if (cut === "later-throw") {
        const bind = owner.bindCommands.bind(owner);
        vi.spyOn(owner, "bindCommands").mockImplementation((environment) =>
          bind({
            ...environment,
            resolve: (commandKey) => {
              const executor = environment.resolve(commandKey);
              if (commandKey !== "settings.write") return executor;
              return {
                ...executor,
                run: (_context, execution) =>
                  Effect.gen(function* () {
                    for (const key of ["first.write", "second.write"])
                      yield* execution.step("native", key, {}, (id) =>
                        Effect.promise(async () => {
                          await owner.markDispatched(id, "bridge");
                          return { ok: true };
                        }),
                      );
                    return null;
                  }),
                retire: (_prepared, outcomes) => {
                  if (outcomes.length > 1) throw Error("second declaration failed");
                  return [
                    {
                      work: key,
                      route: "pods",
                      paths: [
                        ["fields", "/width"],
                        ["fields", "/height"],
                      ],
                    },
                  ];
                },
              };
            },
          }),
        );
      }
      bindCommandRuntime(
        owner,
        bridge,
        testOffer(captures),
        { workspace: work, podsRoot: directory },
        () => Effect.fail(Error("settings.write owns its writer")),
      );
      let crashBytes: Buffer | undefined;
      let workBytes: Array<readonly [string, Buffer]> = [];
      const unsubscribe = owner.subscribe({ kinds: ["action"] }, (receipt) => {
        if (receipt.body.kind !== "action") return;
        const row = receipt.body.value;
        if (
          !crashBytes &&
          row.state === "running" &&
          (cut === "later-throw"
            ? row.steps.filter((step) => step.kind === "native" && step.state === "succeeded")
                .length === 2
            : row.steps.length === 1 && row.steps[0]?.state === "succeeded")
        ) {
          crashBytes = readFileSync(path);
          workBytes = readdirSync(workDir).map(
            (name) => [name, readFileSync(join(workDir, name))] as const,
          );
        }
      });
      const admission = {
        id: "once",
        key: "settings.write",
        target: { kind: "host" as const },
        input: { work: { key, revision: staged.revision } },
      };
      const publish = work.publish.bind(work);
      const refuse = vi.spyOn(work, "publish").mockImplementation(async (...args) => {
        if (cut === "attempt" && args[2].some((patch) => patch.path[0] === "fields"))
          throw Error("one-shot retirement write failure");
        return publish(...args);
      });
      await owner.invoke(admission, { caller, basis: null });
      const attempt = await owner.wait("once");
      refuse.mockRestore();
      expect(attempt.state).toBe(
        cut === "attempt" || cut === "later-throw" ? "incomplete" : "succeeded",
      );
      if (cut === "later-throw") {
        expect(attempt.retirements).toEqual([
          {
            work: key,
            route: "pods",
            paths: [
              ["fields", "/width"],
              ["fields", "/height"],
            ],
          },
        ]);
        expect(attempt.steps).toContainEqual(
          expect.objectContaining({
            key: "work.retirement-declaration",
            state: "failed",
            error: "second declaration failed",
          }),
        );
      }
      unsubscribe();
      // A settled-incomplete attempt carries no success snapshot.
      const originalSnapshot = (await owner.list(undefined, "once"))[0]!.snapshots?.[0];
      await owner.close();
      const expectedFile = cut === "later-throw" ? { width: 1 } : { width: 13, height: 14 };
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual(expectedFile);
      const landed = await stat(file, { bigint: true });
      const otherRoute = cut === "same-path-other-route";
      const outsideInput = cut === "fulfilled-outside-input";
      const partial = cut === "partial" || otherRoute || outsideInput;
      if (crash) {
        expect(crashBytes).toBeDefined();
        expect(workBytes.length).toBeGreaterThan(0);
        // Exact producer bytes at the file commit, before either retirement or basis publication.
        const bytes =
          cut === "legacy" || partial
            ? crashBytes
                ?.toString()
                .split("\n")
                .map((line) => {
                  if (!line) return line;
                  const entry = JSON.parse(line);
                  if (entry.receipt?.body?.kind === "action") {
                    const row = entry.receipt.body.value;
                    if (cut === "legacy") delete row.retirements;
                    if (
                      partial &&
                      row.steps.some((step: { state: string }) => step.state === "succeeded")
                    ) {
                      row.state = "incomplete";
                      row.error = "Interrupted while retiring";
                      row.status = 503;
                      row.result = null;
                      const first = otherRoute
                        ? { work: key, route: "other", paths: [["fields", "/height"]] }
                        : outsideInput
                          ? { work: key, route: "pods", paths: [["fields", "/width"]] }
                          : {
                              work: {
                                ...key,
                                work: memberWork({ pod: "design", path: "other.json" }),
                              },
                              route: "pods",
                              paths: [["fields", "/width"]],
                            };
                      row.retirements = [
                        first,
                        { work: key, route: "pods", paths: [["fields", "/height"]] },
                      ];
                      row.steps.push({
                        id: "retired-width",
                        kind: "publication",
                        key: "work.retire",
                        state: "succeeded",
                        input: row.retirements[0],
                        result: {
                          retired: first.paths,
                          fulfilled: outsideInput
                            ? [...first.paths, ["fields", "/height"]]
                            : first.paths,
                        },
                      });
                    }
                  }
                  return JSON.stringify(entry);
                })
                .join("\n")
            : crashBytes;
        if (!bytes) throw Error("Missing crash journal");
        await writeFile(path, bytes);
        for (const [name, bytes] of workBytes) await writeFile(join(workDir, name), bytes);
      }
      // The production author, as pe-routes builds it: the retirement must carry a real caller,
      // because boot's reconcile runs outside any request.
      const restoredWork = new RouteWorkspace({
        publicationActor: () => workActorOf(currentCaller()),
        registrations: [{ spec: settingsRouteState }],
        store: fileRouteDocumentStore(stateFixture(workDir)),
      });
      if (later) {
        const current = await restoredWork.read(key, "pods");
        const edited = await restoredWork.apply(
          key,
          "pods",
          later === "human"
            ? { kind: "human", via: "local" }
            : { kind: "pea", thread: "test-thread" },
          [{ path: ["fields", "/width"], value: { edit: { value: 21 } } }],
          current!.revision,
        );
        if (!edited.ok) throw Error(JSON.stringify(edited));
      }
      runs.closeAll();
      if (cut === "before" || cut === "after") {
        const publish = restoredWork.publish.bind(restoredWork);
        const died = vi.spyOn(restoredWork, "publish").mockImplementationOnce(async (...args) => {
          if (cut === "after") await publish(...args);
          throw Error("host died at Work retirement");
        });
        const first = journalAt(path, Date.now);
        bindCommandRuntime(
          first,
          bridge,
          testOffer(captures),
          { workspace: restoredWork, podsRoot: directory },
          () => Effect.fail(Error("settings.write owns its writer")),
        );
        await vi.waitFor(() => expect(died).toHaveBeenCalled(), { timeout: 10_000 });
        await first.close();
        died.mockRestore();
        // The same value re-staged after a committed retirement is a new edit, which survives.
        const current = await restoredWork.read(key, "pods");
        if (
          cut === "after" &&
          !(
            await restoredWork.apply(
              key,
              "pods",
              { kind: "human", via: "local" },
              [{ path: ["fields", "/width"], value: { edit: { value: 13 } } }],
              current!.revision,
            )
          ).ok
        )
          throw Error("re-stage refused");
      }
      restarted = journalAt(path, Date.now);
      // Recovery retires from the row's stored data: it never re-enters the command (WorkCommit NoReentry).
      const reentries = vi.spyOn(restarted, "invoke");
      const retire = vi.fn();
      if (crash) {
        const bind = restarted.bindCommands.bind(restarted);
        vi.spyOn(restarted, "bindCommands").mockImplementation((environment) =>
          bind({
            ...environment,
            resolve: (key) => {
              const executor = environment.resolve(key);
              if (key !== "settings.write" || !executor.retire) return executor;
              return {
                ...executor,
                retire: (...args) => {
                  retire();
                  return cut === "declaration" ? [] : (executor.retire?.(...args) ?? []);
                },
              };
            },
          }),
        );
      }
      bindCommandRuntime(
        restarted,
        bridge,
        testOffer(captures),
        { workspace: restoredWork, podsRoot: directory },
        () => Effect.fail(Error("settings.write owns its writer")),
      );
      // Boot finishes the interrupted row by itself: its steps all answered and succeeded, so it
      // retires its Work with no SDK read and no person pressing anything (K1b).
      // Owed is proven success without a completion fact, whoever settled the row.
      if (cut === "legacy") {
        expect(await restarted.recover("once")).toMatchObject({
          state: "incomplete",
          error: expect.stringContaining("Work retirement was not recorded"),
          steps: [{ key: "pod.member.save", state: "succeeded" }],
        });
        expect(retire).not.toHaveBeenCalled();
        const current = await restoredWork.read(key, "pods");
        expect(settingsRouteState.schema.parse(current?.doc).fields["/width"]?.edit).toMatchObject({
          value: 13,
        });
        return;
      }
      const drains = crash || cut === "attempt";
      const recovered = drains
        ? await vi.waitFor(
            async () => {
              const row = (await restarted!.list(undefined, "once"))[0]!;
              expect(row.steps.at(-1)).toMatchObject({
                kind: "publication",
                key: "work.retire",
                state: "succeeded",
                ...(partial ? { input: { route: "pods", paths: [["fields", "/height"]] } } : {}),
              });
              expect(row.state).not.toBe("running");
              return row;
            },
            { timeout: 10_000 },
          )
        : (await restarted.list(undefined, "once"))[0]!;
      expect(recovered.state).toBe(drains || cut === "later-throw" ? "incomplete" : "succeeded");
      if (cut === "later-throw")
        expect(recovered.steps).toContainEqual(
          expect.objectContaining({
            key: "work.retirement-declaration",
            state: "failed",
            error: "second declaration failed",
          }),
        );
      if (partial)
        expect(recovered.steps.at(-1)).toMatchObject({
          key: "work.retire",
          input: { route: "pods", paths: [["fields", "/height"]] },
        });
      expect(reentries).not.toHaveBeenCalled();
      if (cut !== "declaration") expect(retire).not.toHaveBeenCalled();
      if (drains) {
        if (recovered.state !== "incomplete") throw Error(JSON.stringify(recovered));
        expect(recovered.error).toContain("only retires its Work");
      }
      const retired = settingsRouteState.schema.parse((await restoredWork.read(key, "pods"))!.doc);
      expect(retired.fields["/height"]?.edit).toBeNull();
      if (later) expect(retired.fields["/width"]?.edit).toMatchObject({ value: 21, by: later });
      else if (cut === "after" || partial)
        expect(retired.fields["/width"]?.edit).toMatchObject({ value: 13 });
      else expect(retired.fields["/width"]?.edit).toBeNull();
      // The file was written once, before the crash; finishing never writes it again.
      expect(recovered.steps.filter((step) => step.key === "pod.member.save")).toHaveLength(
        cut === "later-throw" ? 0 : 1,
      );
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual(expectedFile);
      expect((await stat(file, { bigint: true })).mtimeNs).toBe(landed.mtimeNs);
      if (cut !== "attempt" && cut !== "later-throw")
        expect(originalSnapshot).toMatchObject({ address: key, workRevision: staged.revision });
      // Its one retirement is spent: two further boots neither retire it again nor add a revision.
      await restarted.reconcile();
      await restarted.close();
      const settledBytes = await readFile(path);
      for (let boot = 0; boot < 2; boot++) {
        restarted = journalAt(path, Date.now);
        bindCommandRuntime(
          restarted,
          bridge,
          testOffer(captures),
          { workspace: restoredWork, podsRoot: directory },
          () => Effect.fail(Error("settings.write owns its writer")),
        );
        await restarted.reconcile();
        expect((await restarted.list(undefined, "once"))[0]!.state).toBe(
          drains || cut === "later-throw" ? "incomplete" : "succeeded",
        );
        await restarted.close();
        expect(await readFile(path)).toEqual(settledBytes);
      }
      restarted = undefined;
    } finally {
      finishTrace();
      runs.closeAll();
      if (restarted) await restarted.close();
      await settle(Scope.close(bridgeScope, Exit.void));
      await rm(directory, { recursive: true, force: true });
    }
  },
);
