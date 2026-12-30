import { feedDep } from "@pe/host-contracts/agent/feed";
import { eq } from "drizzle-orm";
import { Context, Deferred, Effect, Exit, Fiber, Layer, Option, Stream } from "effect";
import { describe, expect } from "vite-plus/test";
import type { Caller, FeedDep } from "@pe/host-contracts/agent";
import { documentKeySchema } from "@pe/host-contracts/agent";
import {
  AuthorityDb,
  ContentStore,
  DbError,
  FactClock,
  FeedDeps,
  HomeRead,
  HomesService,
  hostCoreLayer,
  ReadDoor,
  Refused,
  RequestIdentity,
  RunRegistry,
  sha256Hex,
  writer,
  type ContentAddress,
  type HomeEdit,
  type HomeRef,
  type HomeTier,
  type Sha256,
  type Writer,
} from "../src/index.ts";
import { homeReadLayer, homesServiceLayer, homeWrite } from "../src/homes/index.ts";
import { defineRead } from "../src/reads/index.ts";
import { z } from "zod";
import { effectTest } from "./effect-test.ts";
import { createInMemoryTestLayer } from "./in-memory-layer.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const human: Caller = { kind: "human", via: "local" };
const pea: Caller = { kind: "pea", context: "ctx", thread: "thread-1" };

const stoppableRuns = () => {
  const stopped = new Set<string>();
  const layer = Layer.succeed(
    RunRegistry,
    RunRegistry.of({
      open: () => Effect.void,
      apply: (event) =>
        Effect.sync(() => {
          if (event.type === "stop-requested") stopped.add(event.thread);
        }),
      assertRunAdmission: (caller) =>
        caller.kind === "pea" && stopped.has(caller.thread)
          ? Effect.fail(
              new Refused({
                next: { kind: "person" },
                problem: "run.stopped",
                status: 409,
                message: "Stopped.",
              }),
            )
          : Effect.void,
    }),
  );
  return { stopped, layer };
};

const bootHost = (
  name: string,
  initialHomes?: ReadonlyArray<{ tier: HomeTier; label: string; writable?: boolean }>,
) =>
  Effect.gen(function* () {
    const host = createInMemoryTestLayer({
      serviceName: name,
      ...(initialHomes && { initialHomes }),
    });
    const runs = stoppableRuns();
    const pointers = new Map<string, string>();
    const ports = Layer.mergeAll(host.layer, runs.layer);
    const layer = Layer.mergeAll(
      homesServiceLayer,
      homeReadLayer({
        projectPointer: (document) =>
          Effect.sync(() => Option.fromNullishOr(pointers.get(document))),
      }),
    ).pipe(Layer.provideMerge(ports));
    const ctx = yield* Layer.build(layer);
    const homes = Context.get(ctx, HomesService);
    const reads = Context.get(ctx, HomeRead);
    const content = Context.get(ctx, ContentStore);
    const db = Context.get(ctx, AuthorityDb);
    const all = yield* content.homes;
    const home = (tier: HomeTier) => all.find((h) => h.tier === tier)!;
    const write =
      (caller: Caller) =>
      <A>(fn: (by: Writer) => Effect.Effect<A, Refused>) =>
        writer({ requestId: crypto.randomUUID(), caller, readOnly: false }).pipe(
          Effect.flatMap(fn),
          Effect.provide(ctx),
        );
    const deps: FeedDep[] = [];
    const reading = Effect.provideService(FeedDeps, {
      record: (dep) => Effect.sync(() => void deps.push(dep)),
      consume: () => Effect.void,
    });
    const fileText = (at: ContentAddress) =>
      content.read(at).pipe(
        Effect.map((found) => (Option.isSome(found) ? decoder.decode(found.value.bytes) : null)),
        Effect.orDie,
      );
    const rows = db.read((d) => d.select().from(homeWrite).orderBy(homeWrite.seq).all());
    return {
      homes,
      reads,
      content,
      db,
      home,
      write,
      ctx,
      deps,
      reading,
      fileText,
      rows,
      runs,
      controls: host.controls,
      pointers,
    };
  });

const at = (home: HomeRef, relPath: string): ContentAddress => ({
  tier: home.tier,
  homeId: home.homeId,
  relPath,
});
const put = (
  address: ContentAddress,
  text: string | null,
  prior: string | null | "any",
): HomeEdit => ({
  at: address,
  bytes: text === null ? null : encoder.encode(text),
  expect: prior === "any" ? "any" : { priorSha256: prior === null ? null : sha256Hex(prior) },
});
const refusal = <A>(effect: Effect.Effect<A, Refused>) =>
  Effect.flip(effect).pipe(
    Effect.map((r) => ({ problem: r.problem, status: r.status, message: r.message })),
  );

describe("Gate 3: homes, settings and logical paths", () => {
  effectTest(
    "A -> B -> A: undo keys on home_write.seq, never on content, with no hidden saves",
    () =>
      Effect.gen(function* () {
        const h = yield* bootHost("homes-aba");
        const fans = at(h.home("user"), "Settings/fans.json");
        const [w1] = yield* h.write(human)((by) => h.homes.apply([put(fans, "A", null)], by));
        const [w2] = yield* h.write(human)((by) => h.homes.apply([put(fans, "B", "A")], by));
        const [w3] = yield* h.write(human)((by) => h.homes.apply([put(fans, "A", "B")], by));
        expect([w1!.seq, w2!.seq, w3!.seq]).toEqual([1, 2, 3]);
        const history = yield* h.homes.history(fans);
        expect(history.map((w) => [w.seq, w.undoneBySeq])).toEqual([
          [1, null],
          [2, null],
          [3, null],
        ]);

        expect(yield* refusal(h.write(human)((by) => h.homes.undo(2, by)))).toMatchObject({
          problem: "home.conflict",
          status: 409,
        });
        expect(yield* refusal(h.write(human)((by) => h.homes.undo(1, by)))).toMatchObject({
          problem: "home.conflict",
        });

        const u3 = yield* h.write(human)((by) => h.homes.undo(3, by));
        expect(u3).toMatchObject({ seq: 4, sha256: sha256Hex("B"), priorSha256: sha256Hex("A") });
        expect(yield* h.fileText(fans)).toBe("B");
        const u2 = yield* h.write(human)((by) => h.homes.undo(2, by));
        expect(u2.seq).toBe(5);
        expect(yield* h.fileText(fans)).toBe("A");
        const u1 = yield* h.write(human)((by) => h.homes.undo(1, by));
        expect(u1).toMatchObject({ seq: 6, sha256: null, priorSha256: sha256Hex("A") });
        expect(yield* h.fileText(fans)).toBeNull();
        expect((yield* h.homes.history(fans)).map((w) => [w.seq, w.undoneBySeq])).toEqual([
          [1, 6],
          [2, 5],
          [3, 4],
          [4, null],
          [5, null],
          [6, null],
        ]);
        expect(yield* refusal(h.write(human)((by) => h.homes.undo(3, by)))).toMatchObject({
          problem: "home.undone",
        });
        yield* h.write(human)((by) => h.homes.undo(6, by));
        expect(yield* h.fileText(fans)).toBe("A");
      }),
  );

  effectTest("undo refuses home.conflict when the file moved outside the service since seq", () =>
    Effect.gen(function* () {
      const h = yield* bootHost("homes-moved");
      const fans = at(h.home("user"), "Settings/fans.json");
      yield* h.write(human)((by) => h.homes.apply([put(fans, "A", null)], by));
      const [w2] = yield* h.write(human)((by) => h.homes.apply([put(fans, "B", "A")], by));
      yield* h.content.write(fans, encoder.encode("edited by hand"), {
        priorSha256: sha256Hex("B"),
      });
      expect(yield* refusal(h.write(human)((by) => h.homes.undo(w2!.seq, by)))).toEqual({
        problem: "home.conflict",
        status: 409,
        message: "Settings/fans.json (user) moved since write 2. Nothing was written.",
      });
      expect(yield* h.fileText(fans)).toBe("edited by hand");
      expect((yield* h.rows).map((r) => [r.seq, r.undoneBySeq, r.state])).toEqual([
        [1, null, "applied"],
        [2, null, "applied"],
      ]);
      expect(yield* refusal(h.write(pea)((by) => h.homes.undo(1, by)))).toMatchObject({
        problem: "home.not-author",
      });
    }),
  );

  effectTest("apply retracts its home_write row when ContentStore.write fails", () =>
    Effect.gen(function* () {
      const h = yield* bootHost("homes-retract", [
        { tier: "user", label: "User", writable: true },
        { tier: "firm", label: "Firm", writable: false },
      ]);
      const firm = at(h.home("firm"), "Settings/fans.json");
      const user = at(h.home("user"), "Settings/fans.json");
      expect(
        yield* refusal(h.write(human)((by) => h.homes.apply([put(firm, "X", null)], by))),
      ).toMatchObject({
        problem: "home.denied",
        status: 403,
      });
      expect(yield* h.rows).toEqual([]);
      expect(
        yield* refusal(
          h.write(human)((by) => h.homes.apply([put(user, "U", null), put(firm, "X", null)], by)),
        ),
      ).toEqual({
        problem: "home.denied",
        status: 403,
        message:
          "Settings/fans.json (firm): the home refused access. The file changes were undone: Settings/fans.json (user) restored.",
      });
      expect(yield* h.fileText(user)).toBeNull();
      expect(
        (yield* h.rows).map((r) => [r.seq, r.sha256 === null, r.undoOfSeq, r.undoneBySeq]),
      ).toEqual([
        [2, false, null, 4],
        [4, true, 2, null],
      ]);
      expect(
        yield* refusal(
          h.write(human)((by) =>
            h.homes.apply([put(at(h.home("user"), "../escape"), "X", null)], by),
          ),
        ),
      ).toMatchObject({ problem: "home.invalid-path", status: 422 });
    }),
  );

  effectTest(
    "applyThen is file-first: a failing `then` puts the files back and reports it honestly",
    () =>
      Effect.gen(function* () {
        const h = yield* bootHost("homes-then");
        const user = at(h.home("user"), "Settings/aperture.json");
        const firm = at(h.home("firm"), "Settings/aperture.json");
        yield* h.write(human)((by) => h.homes.apply([put(user, "old-user", null)], by));
        const t3Failed = new Refused({
          next: { kind: "again" },
          problem: "t3.unavailable",
          status: 503,
          message: "T3 settings are unavailable.",
        });

        const seen: Array<string | null> = [];
        const failing = Effect.gen(function* () {
          seen.push(yield* h.fileText(user), yield* h.fileText(firm));
          return yield* t3Failed;
        });
        expect(
          yield* refusal(
            h.write(human)((by) =>
              h.homes.applyThen(
                [put(user, "new-user", "old-user"), put(firm, "new-firm", null)],
                failing,
                by,
              ),
            ),
          ),
        ).toEqual({
          problem: "t3.unavailable",
          status: 503,
          message:
            "T3 settings are unavailable. The file changes were undone: Settings/aperture.json (firm), Settings/aperture.json (user) restored.",
        });
        expect(seen).toEqual(["new-user", "new-firm"]);
        expect(yield* h.fileText(user)).toBe("old-user");
        expect(yield* h.fileText(firm)).toBeNull();

        const racing = Effect.gen(function* () {
          yield* h.content
            .write(firm, encoder.encode("someone else"), {
              priorSha256: sha256Hex("new-firm"),
            })
            .pipe(Effect.orDie);
          return yield* t3Failed;
        });
        const partial = yield* refusal(
          h.write(human)((by) =>
            h.homes.applyThen(
              [put(user, "new-user", "old-user"), put(firm, "new-firm", null)],
              racing,
              by,
            ),
          ),
        );
        expect(partial.problem).toBe("home.rollback-incomplete");
        expect(partial.message).toBe(
          "T3 settings are unavailable. Changed: Settings/aperture.json (firm), Settings/aperture.json (user). " +
            "Restored: Settings/aperture.json (user). " +
            "Still changed: Settings/aperture.json (firm) (Settings/aperture.json (firm) changed since it was read. Nothing was written.).",
        );
        expect(partial.message).not.toMatch(/nothing changed/i);
        expect(yield* h.fileText(user)).toBe("old-user");
        expect(yield* h.fileText(firm)).toBe("someone else");

        const ok = yield* h.write(human)((by) =>
          h.homes.applyThen([put(user, "saved", "old-user")], Effect.succeed("t3-applied"), by),
        );
        expect(ok.result).toBe("t3-applied");
        expect(ok.writes.map((w) => w.sha256)).toEqual([sha256Hex("saved")]);
      }),
  );

  effectTest("Stop refuses Pea apply, applyThen and undo, and lets a person through", () =>
    Effect.gen(function* () {
      const h = yield* bootHost("homes-stop");
      const fans = at(h.home("user"), "Settings/fans.json");
      const [peaWrite] = yield* h.write(pea)((by) => h.homes.apply([put(fans, "pea-1", null)], by));
      h.runs.stopped.add("thread-1");
      let thenRan = false;
      const attempts: ReadonlyArray<(by: Writer) => Effect.Effect<unknown, Refused>> = [
        (by) => h.homes.apply([put(fans, "pea-2", "pea-1")], by),
        (by) =>
          h.homes.applyThen(
            [put(fans, "pea-2", "pea-1")],
            Effect.sync(() => void (thenRan = true)),
            by,
          ),
        (by) => h.homes.undo(peaWrite!.seq, by),
      ];
      for (const attempt of attempts)
        expect(yield* refusal(h.write(pea)(attempt))).toMatchObject({ problem: "run.stopped" });
      expect(thenRan).toBe(false);
      expect(yield* h.fileText(fans)).toBe("pea-1");
      expect((yield* h.rows).map((r) => r.seq)).toEqual([1]);
      yield* h.write(human)((by) => h.homes.apply([put(fans, "human", "pea-1")], by));
      expect(yield* h.fileText(fans)).toBe("human");
      expect(
        yield* refusal(
          writer({ requestId: crypto.randomUUID(), caller: human, readOnly: true }).pipe(
            Effect.provide(h.ctx),
          ),
        ),
      ).toMatchObject({ problem: "auth.read-only", status: 403 });
    }),
  );

  effectTest(
    "a crash between recording an undo and moving the file retracts it and frees its target",
    () =>
      Effect.gen(function* () {
        const h = yield* bootHost("homes-settle-retract");
        const fans = at(h.home("user"), "Settings/fans.json");
        yield* h.write(human)((by) => h.homes.apply([put(fans, "A", null)], by));
        const [w2] = yield* h.write(human)((by) => h.homes.apply([put(fans, "B", "A")], by));
        yield* h.db
          .tx("crashed-undo", (t) => {
            const [undo] = t
              .insert(homeWrite)
              .values({
                tier: fans.tier,
                homeId: fans.homeId,
                relPath: fans.relPath,
                sha256: sha256Hex("A"),
                priorSha256: sha256Hex("B"),
                atMs: 0,
                byJson: JSON.stringify(human),
                state: "pending",
                undoOfSeq: w2!.seq,
              })
              .returning({ seq: homeWrite.seq })
              .all();
            t.update(homeWrite)
              .set({ undoneBySeq: undo!.seq })
              .where(eq(homeWrite.seq, w2!.seq))
              .returning()
              .all();
          })
          .pipe(Effect.orDie);
        expect((yield* h.rows).map((r) => [r.seq, r.state, r.undoneBySeq])).toEqual([
          [1, "applied", null],
          [2, "applied", 3],
          [3, "pending", null],
        ]);

        expect((yield* h.homes.history(fans)).map((w) => [w.seq, w.undoneBySeq])).toEqual([
          [1, null],
          [2, null],
        ]);
        expect((yield* h.rows).map((r) => [r.seq, r.state, r.undoneBySeq])).toEqual([
          [1, "applied", null],
          [2, "applied", null],
        ]);
        const undo = yield* h.write(human)((by) => h.homes.undo(w2!.seq, by));
        expect(undo).toMatchObject({ seq: 4, sha256: sha256Hex("A"), priorSha256: sha256Hex("B") });
        expect(yield* h.fileText(fans)).toBe("A");
      }),
  );

  effectTest("Gate 4: the real pe.db CHECK refuses OS paths in home_write", () =>
    Effect.gen(function* () {
      const h = yield* bootHost("homes-check");
      const insert = (homeId: string, relPath: string) =>
        h.db
          .tx("bad-row", (t) =>
            t
              .insert(homeWrite)
              .values({
                tier: "user",
                homeId,
                relPath,
                sha256: null,
                priorSha256: null,
                atMs: 0,
                byJson: "{}",
                state: "applied",
              })
              .returning({ seq: homeWrite.seq })
              .all(),
          )
          .pipe(Effect.flip);
      for (const relPath of [
        "C:\\foo",
        "G:\\bar",
        "a\\b",
        "/abs",
        "../escape",
        "a/../b",
        "a//b",
        "",
      ]) {
        const error = yield* insert("home_ok", relPath);
        expect(error, relPath).toBeInstanceOf(DbError);
        expect(error.code, relPath).toBe("constraint");
      }
      for (const homeId of ["C:\\Users\\pe", "G:", "/home/pe", "a\\b"]) {
        const error = yield* insert(homeId, "Settings/fans.json");
        expect(error.code, homeId).toBe("constraint");
      }
      const badSha = yield* h.db
        .tx("bad-sha", (t) =>
          t
            .insert(homeWrite)
            .values({
              tier: "user",
              homeId: "home_ok",
              relPath: "a.json",
              sha256: "C:\\x",
              atMs: 0,
              byJson: "{}",
              state: "applied",
            })
            .returning()
            .all(),
        )
        .pipe(Effect.flip);
      expect(badSha.code).toBe("constraint");
      expect(yield* h.rows).toEqual([]);
    }),
  );

  effectTest("HomeRead: tiers most specific first, by logical address, recording each dep", () =>
    Effect.gen(function* () {
      const h = yield* bootHost("homes-read");
      const project = h.controls.content.registerPointer("\\\\server\\Projects\\P1\\Pe", {
        label: "P1",
      });
      const document = documentKeySchema.parse("doc-1");
      h.pointers.set(document, "\\\\server\\Projects\\P1\\Pe");
      yield* h.write(human)((by) =>
        h.homes.apply(
          [
            put(at(h.home("user"), "Settings/fans.json"), '{"rpm":1}', null),
            put(at(project, "Settings/fans.json"), "not json", null),
          ],
          by,
        ),
      );
      const tiers = yield* h.reads.tiers("fans", document).pipe(h.reading);
      expect(tiers.map((t) => [t.home.tier, t.at.relPath, t.value, t.problem === null])).toEqual([
        ["user", "Settings/fans.json", { rpm: 1 }, true],
        ["project", "Settings/fans.json", null, false],
        ["firm", "Settings/fans.json", null, true],
      ]);
      expect(tiers[0]!.sha256).toBe(sha256Hex('{"rpm":1}') as Sha256);
      for (const tier of tiers) expect(JSON.stringify(tier.at)).not.toMatch(/\\\\|:\/|^\//);
      expect(h.deps).toEqual([
        feedDep.settings("user", "fans"),
        feedDep.settings("project", "fans"),
        feedDep.settings("firm", "fans"),
        "document:doc-1",
        `file:${h.home("user").homeId}/Settings/fans.json`,
        `file:${project.homeId}/Settings/fans.json`,
        `file:${h.home("firm").homeId}/Settings/fans.json`,
      ]);
      expect(yield* refusal(h.reads.tiers("../x", null).pipe(h.reading))).toMatchObject({
        problem: "home.invalid-owner",
      });
      const listed = yield* h.reads.list(at(h.home("user"), "")).pipe(h.reading);
      expect(listed.map((e) => e.address.relPath)).toEqual(["Settings/fans.json"]);
    }),
  );

  effectTest(
    "I-SPLIT-2: HomeRead.tiers surfaces a SettingTier.problem when sync split Pe.Tools into sibling copies",
    () =>
      Effect.gen(function* () {
        const host = createInMemoryTestLayer({ serviceName: "homes-split-copy" });
        host.controls.content.registerPointer("\\\\server\\Projects\\P2\\Pe", {
          label: "P2",
        });
        const document = documentKeySchema.parse("doc-split");
        const baseCtx = yield* Layer.build(host.layer);
        const baseContent = Context.get(baseCtx, ContentStore);
        let splitCopies: readonly {
          readonly at: ContentAddress;
          readonly names: readonly string[];
        }[] = [];
        const splitContent = ContentStore.of({
          ...baseContent,
          stores: (under) =>
            baseContent.stores(under).pipe(
              Effect.map((result) => ({
                ...result,
                folders: [...result.folders, ...splitCopies],
              })),
            ),
        });
        const readLayer = homeReadLayer({
          projectPointer: () => Effect.succeed(Option.some("\\\\server\\Projects\\P2\\Pe")),
        }).pipe(
          Layer.provideMerge(
            Layer.succeedContext(Context.add(baseCtx, ContentStore, splitContent)),
          ),
        );
        const ctx = yield* Layer.build(readLayer);
        const reads = Context.get(ctx, HomeRead);
        const reading = Effect.provideService(FeedDeps, {
          record: () => Effect.void,
          consume: () => Effect.void,
        });

        const cleanTiers = yield* reads.tiers("fans", document).pipe(reading);
        const cleanProject = cleanTiers.find((t) => t.home.tier === "project")!;
        expect(cleanProject.value).toBeNull();
        expect(cleanProject.problem).toBeNull();

        splitCopies = [
          {
            at: { tier: "project", homeId: "store_split_1", relPath: "Settings" },
            names: ["ducts.json"],
          },
        ];
        const sizingTiers = yield* reads.tiers("sizing", document).pipe(reading);
        const sizingProject = sizingTiers.find((t) => t.home.tier === "project")!;
        expect(sizingProject.value).toBeNull();
        expect(sizingProject.problem).toBeNull();

        const ductsTiers = yield* reads.tiers("ducts", document).pipe(reading);
        const ductsProject = ductsTiers.find((t) => t.home.tier === "project")!;
        expect(ductsProject.value).toBeNull();
        expect(ductsProject.problem).toContain("split");
        expect(ductsProject.problem).toContain("Settings/ducts.json");
      }),
  );

  effectTest("two hosts in one process share no home, row or blob", () =>
    Effect.gen(function* () {
      const [a, b] = yield* Effect.all([bootHost("host-a"), bootHost("host-b")], {
        concurrency: "unbounded",
      });
      expect(a.home("user").homeId).not.toBe(b.home("user").homeId);
      const fansA = at(a.home("user"), "Settings/fans.json");
      const fansB = at(b.home("user"), "Settings/fans.json");
      yield* Effect.all(
        [
          a.write(human)((by) => a.homes.apply([put(fansA, "from-a", null)], by)),
          b.write(pea)((by) => b.homes.apply([put(fansB, "from-b", null)], by)),
        ],
        { concurrency: "unbounded" },
      );
      expect(yield* a.fileText(fansA)).toBe("from-a");
      expect(yield* b.fileText(fansB)).toBe("from-b");
      expect(Exit.isFailure(yield* Effect.exit(b.content.read(fansA)))).toBe(true);
      expect((yield* a.rows).map((r) => [r.seq, r.homeId])).toEqual([[1, fansA.homeId]]);
      expect((yield* b.rows).map((r) => [r.seq, r.homeId])).toEqual([[1, fansB.homeId]]);
      b.runs.stopped.add("thread-1");
      yield* a.write(pea)((by) => a.homes.apply([put(fansA, "pea-on-a", "from-a")], by));
      expect(
        yield* refusal(b.write(pea)((by) => b.homes.apply([put(fansB, "x", "from-b")], by))),
      ).toMatchObject({
        problem: "run.stopped",
      });
      expect(
        yield* a
          .write(pea)((by) => a.homes.undo(2, by))
          .pipe(Effect.map((w) => w.seq)),
      ).toBe(3);
      expect((yield* b.homes.history(fansB)).map((w) => w.seq)).toEqual([1]);
    }),
  );

  effectTest(
    "C7: HomesService.apply advances FactClock synchronously and forces ReadDoor retry even without ContentStore.changes",
    () =>
      Effect.gen(function* () {
        const host = createInMemoryTestLayer({ serviceName: "homes-c7" });
        const runs = stoppableRuns();
        const baseCtx = yield* Layer.build(Layer.mergeAll(host.layer, runs.layer));
        const baseContent = Context.get(baseCtx, ContentStore);
        const silentContent = ContentStore.of({ ...baseContent, changes: Stream.empty });
        const ports = Layer.succeedContext(Context.add(baseCtx, ContentStore, silentContent));
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let attempts = 0;
        const user = (yield* silentContent.homes).find((h) => h.tier === "user")!;
        const fans = at(user, "Settings/fans.json");

        const fansRead = defineRead({
          key: "settings.fans",
          input: z.object({}),
          run: () =>
            Effect.gen(function* () {
              const hr = yield* HomeRead;
              attempts++;
              const tier = yield* hr.file(fans);
              if (attempts === 1) {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
              }
              return Option.isSome(tier) ? decoder.decode(tier.value.bytes) : null;
            }),
        });
        const services = hostCoreLayer({ reads: [fansRead] }).pipe(Layer.provideMerge(ports));
        const ctx = yield* Layer.build(services);
        const homes = Context.get(ctx, HomesService);
        const readDoor = Context.get(ctx, ReadDoor);
        const clock = Context.get(ctx, FactClock);

        const seqBefore = yield* clock.last;

        const readFiber = yield* Effect.forkChild(
          readDoor.value({ read: "settings.fans", args: {} }).pipe(
            Effect.provideService(RequestIdentity, {
              requestId: "c7-read",
              caller: human,
              readOnly: true,
            }),
            Effect.provide(ctx),
          ),
        );

        yield* Deferred.await(entered);
        const by = yield* writer({
          requestId: "c7-req",
          caller: human,
          readOnly: false,
        }).pipe(Effect.provide(ctx));
        yield* homes.apply([put(fans, '{"rpm":42}', null)], by);
        const seqAfter = yield* clock.last;
        expect(seqAfter).toBeGreaterThan(seqBefore);

        yield* Deferred.succeed(release, undefined);
        const answer = yield* Fiber.join(readFiber);
        expect(attempts).toBe(2);
        expect(answer.value).toBe('{"rpm":42}');
        expect(answer.seq).toBeGreaterThanOrEqual(seqAfter);
      }),
  );
});
