import { storedFiles } from "@pe/host-contracts/node/kinds";
import { sha256Hex } from "@pe/host-contracts/node/kinds";
import { homes } from "@pe/host-internal/target-homes";

/**
 * The desktop Homes door on a real temp home, real `pe.db` and real files (ADR 0072 seam 5): a
 * settings save is a `home_write` row by logical address, undo and the Timeline key on `seq`, and
 * an Aperture clear whose T3 apply fails puts the tier file back and says so.
 */
import {
  AuthorityDb,
  workAuthor,
  writer,
  type Writer,
  ContentStore,
  HomesService,
  RunRegistry,
  type RequestIdentityValue,
} from "@pe/host-core";
import { readTier } from "@pe/host-internal/settings-files";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { bindT3ProviderInstances, saveApertureGateway } from "../src/aperture-gateway.ts";
import { desktopHostLayer } from "../src/compose.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import {
  applyHome,
  undoHome,
  homeFileKind,
  homeWriteLog,
  type HomesServices,
} from "../src/home-apply.ts";
import { createHomeWriteTimelineSource, writeSettingTier } from "../src/tiered-settings.ts";
import { settle } from "./effect-test.ts";

const hostState = () => resolveDesktopHostConfig().stateTree();

const human = { kind: "human", via: "local" } as const;
const humanIdentity: RequestIdentityValue = {
  requestId: "home-door-test",
  caller: human,
  readOnly: false,
};
const page = (name: string) => `page:@pages/${name}`;
const ribbonFile = () => readTier("user", "toolbar", null);

describe("desktop Homes door", () => {
  let scope: Scope.Closeable;
  let by: Writer;
  let services: Context.Context<HomesServices>;
  let homeWriteTimelineSource: ReturnType<typeof createHomeWriteTimelineSource>;

  beforeAll(async () => {
    scope = Scope.makeUnsafe();
    const full = await settle(
      Layer.buildWithScope(desktopHostLayer(resolveDesktopHostConfig()), scope),
    );
    services = Context.make(HomesService, Context.get(full, HomesService)).pipe(
      Context.add(ContentStore, Context.get(full, ContentStore)),
      Context.add(AuthorityDb, Context.get(full, AuthorityDb)),
      Context.add(RunRegistry, Context.get(full, RunRegistry)),
    );
    by = await settle(writer(humanIdentity).pipe(Effect.provide(services)));
    homeWriteTimelineSource = createHomeWriteTimelineSource(services);
  });

  afterAll(async () => {
    await settle(Scope.close(scope, Exit.void));
  });

  const save = (value: string, expectedSha256: string | null, identity = humanIdentity) =>
    writeSettingTier(
      { owner: "toolbar", tier: "user", path: ["ribbon"], value, expectedSha256 },
      { identity, services },
    );
  const timeline = () => homeWriteTimelineSource.read([], workAuthor(human)!.key, [], ["toolbar"]);

  test("A -> B -> A settings saves are three seq-keyed writes, undone one seq at a time", async () => {
    const user = homes().find((home) => home.tier === "user")!;
    const first = await save(page("a"), null);
    expect(first.ok).toBe(true);
    const second = await save(page("b"), ribbonFile().sha256);
    const third = await save(page("a"), ribbonFile().sha256);
    expect([second.ok, third.ok]).toEqual([true, true]);
    // No OS path is recorded: the row names the file by its home id and relative path.
    const log = await homeWriteLog(services);
    expect(log.map((w) => [w.seq, w.at.tier, w.at.relPath, w.undoneBySeq])).toEqual([
      [1, "user", "Settings/toolbar.json", null],
      [2, "user", "Settings/toolbar.json", null],
      [3, "user", "Settings/toolbar.json", null],
    ]);
    expect(JSON.stringify(log)).not.toContain(user.root);

    // The file holds A again, as after write 1: the Timeline still offers write 3, not a hidden save.
    const before = await timeline();
    expect(before.rows.map((r) => ("seq" in r ? [r.seq, r.undoable] : r))).toEqual([
      [1, false],
      [2, false],
      [3, true],
    ]);
    expect(before.undo).toMatchObject({ ref: { homeWrite: 3 }, refusal: null });

    const foreign = await settle(
      writer({ ...humanIdentity, caller: { ...human, login: "other" } }).pipe(
        Effect.provide(services),
      ),
    );
    const theirs = await homeWriteTimelineSource.read(
      [],
      workAuthor(foreign.caller)!.key,
      [],
      ["toolbar"],
    );
    expect(theirs.undo).toBeNull();
    expect(theirs.rows.every((row) => row.kind === "home-write" && !row.undoable)).toBe(true);
    await expect(homeWriteTimelineSource.step("undo", before.undo!.ref, foreign)).rejects.toThrow(
      /no longer available/,
    );
    const sha = ribbonFile().sha256;
    expect(await undoHome(services, 3, foreign)).toMatchObject({
      ok: false,
      refused: { problem: "home.not-author" },
    });
    expect(ribbonFile().sha256).toBe(sha);
    expect(await homeWriteLog(services)).toEqual(log);
    await homeWriteTimelineSource.step("undo", before.undo!.ref, by);
    expect((ribbonFile().json as { ribbon: string }).ribbon).toBe(page("b"));
    const middle = await timeline();
    expect(middle.undo).toMatchObject({ ref: { homeWrite: 2 }, refusal: null });
    await homeWriteTimelineSource.step("undo", middle.undo!.ref, by);
    expect((ribbonFile().json as { ribbon: string }).ribbon).toBe(page("a"));
    // A first save undoes to absence.
    await homeWriteTimelineSource.step("undo", (await timeline()).undo!.ref, by);
    expect(ribbonFile().sha256).toBeNull();
    expect((await homeWriteLog(services)).map((w) => [w.seq, w.undoneBySeq, w.undoOfSeq])).toEqual([
      [1, 6, null],
      [2, 5, null],
      [3, 4, null],
      [4, null, 3],
      [5, null, 2],
      [6, null, 1],
    ]);
    // Every save left its file whole: no staged temp file survives beside it, first save included.
    const settings = dirname(ribbonFile().path!);
    expect(
      existsSync(settings) ? readdirSync(settings).filter((n) => n.endsWith(".tmp")) : [],
    ).toEqual([]);
  });

  test("the local Settings UI can undo the operator's toolbar save without taking other authors' history", async () => {
    const operator = { ...humanIdentity, caller: { kind: "human", via: "cli" } } as const;
    const picked = await save(page("picker"), null, operator);
    if (!picked.ok) throw Error(picked.message);
    const shown = await timeline();
    expect(shown.undo).toMatchObject({ ref: { homeWrite: picked.seq }, refusal: null });
    expect(shown.rows.at(-1)).toMatchObject({ by: "human", undoable: true });
    expect(workAuthor(operator.caller)).not.toEqual(workAuthor(human));
    for (const caller of [
      { ...human, login: "other" },
      { ...human, device: "other" },
      { ...human, via: "tailnet" },
      { ...operator.caller, login: "other" },
    ] as const) {
      const theirs = await homeWriteTimelineSource.read(
        [],
        workAuthor(caller)!.key,
        [],
        ["toolbar"],
      );
      expect(theirs.undo).toBeNull();
      expect(await undoHome(services, picked.seq, { ...humanIdentity, caller })).toMatchObject({
        ok: false,
        refused: { problem: "home.not-author" },
      });
    }

    const local = await save(page("browser"), ribbonFile().sha256);
    if (!local.ok) throw Error(local.message);
    expect(await undoHome(services, local.seq, operator)).toMatchObject({
      ok: false,
      refused: { problem: "home.not-author" },
    });
    expect(await undoHome(services, picked.seq, by)).toMatchObject({
      ok: false,
      refused: { problem: "home.conflict" },
    });
    await homeWriteTimelineSource.step("undo", (await timeline()).undo!.ref, by);
    expect((await timeline()).undo).toEqual(shown.undo);
    await homeWriteTimelineSource.step("undo", shown.undo!.ref, by);
    expect(ribbonFile().sha256).toBeNull();
    const log = await homeWriteLog(services);
    expect(log.find((row) => row.seq === picked.seq)?.by).toEqual(operator.caller);
    expect(log.at(-1)).toMatchObject({ by: human, undoOfSeq: picked.seq });

    for (const fields of [{ device: "another" }, { login: "another" }]) {
      const named = { ...operator, caller: { ...operator.caller, ...fields } };
      const foreign = await save(page("foreign"), null, named);
      if (!foreign.ok) throw Error(foreign.message);
      expect((await timeline()).undo).toBeNull();
      expect(await undoHome(services, foreign.seq, by)).toMatchObject({
        ok: false,
        refused: { problem: "home.not-author" },
      });
      expect((await undoHome(services, foreign.seq, named)).ok).toBe(true);
    }

    const another = await save(page("another"), null, operator);
    if (!another.ok) throw Error(another.message);
    const restore = await undoHome(services, another.seq, operator);
    if (!restore.ok) throw Error(restore.refused.message);
    expect(await undoHome(services, restore.value.seq, by)).toMatchObject({
      ok: false,
      refused: { problem: "home.not-author" },
    });

    const { root } = homes().find((home) => home.tier === "user")!;
    const file = { tier: "user", root, path: join(root, "Settings", "ducts.json") } as const;
    const other = await applyHome(services, file, "{}", null, operator);
    if (!other.ok) throw Error(other.refused.message);
    expect(await undoHome(services, other.value.seq, by)).toMatchObject({
      ok: false,
      refused: { problem: "home.not-author" },
    });
    expect((await undoHome(services, other.value.seq, operator)).ok).toBe(true);
  });

  test("a hand edit after a save refuses its undo and writes nothing", async () => {
    const wrote = await save(page("c"), ribbonFile().sha256);
    expect(wrote.ok).toBe(true);
    const path = ribbonFile().path!;
    writeFileSync(path, '{"ribbon":"edited by hand"}\n');
    const current = await timeline();
    expect(current.undo?.refusal).toBeNull();
    await expect(homeWriteTimelineSource.step("undo", current.undo!.ref, by)).rejects.toThrow(
      /moved since write \d+\. Nothing was written\./,
    );
    expect(readFileSync(path, "utf8")).toBe('{"ribbon":"edited by hand"}\n');
  });

  test("Aperture clear is file first: a failing T3 apply puts the tier file back and says so", async () => {
    const aperture = () => readTier("user", "aperture", null);
    const seeded = await writeSettingTier(
      {
        owner: "aperture",
        tier: "user",
        path: ["gateway"],
        value: "https://gw.example",
        expectedSha256: null,
      },
      { managedBy: "PUT /pe/aperture", identity: humanIdentity, services },
    );
    expect(seeded.ok).toBe(true);
    const before = readFileSync(aperture().path!, "utf8");
    const applied: unknown[] = [];
    const release = bindT3ProviderInstances({
      read: async () => ({ "aperture-messages-0123456789": { driver: "claudeAgent" } }),
      apply: async (mutations) => {
        applied.push(mutations);
        // T3 sees the user tier already cleared when it is asked to change.
        expect((aperture().json as { gateway: unknown }).gateway).toBe(false);
        throw new Error("settings not loaded");
      },
    });
    try {
      const answer = await saveApertureGateway({ gateway: null }, services, humanIdentity);
      expect(answer).toEqual({
        refused: true,
        status: 503,
        message:
          "T3 settings are unavailable: settings not loaded The file changes were undone: Settings/aperture.json (user) restored.",
      });
      expect(applied).toHaveLength(1);
      expect(readFileSync(aperture().path!, "utf8")).toBe(before);
    } finally {
      release();
    }
    const log = await homeWriteLog(services);
    const last = log.at(-1)!;
    expect(last.undoOfSeq).toBe(log.at(-2)!.seq);
    expect(join(...last.at.relPath.split("/"))).toBe(join("Settings", "aperture.json"));
  });

  test("Stop on the booted RunRegistry refuses a Pea settings save through the same graph (P-070 / H9)", async () => {
    const runs = Context.get(services, RunRegistry);
    const run = { thread: "t-home-stop", turn: "u-home-stop" } as const;
    await settle(runs.open(run, [], false));
    await settle(runs.apply({ type: "stop-requested", ...run }));
    const stoppedPea: RequestIdentityValue = {
      requestId: "pea-stopped-home",
      caller: {
        kind: "pea",
        context: "t3:t-home-stop:u-home-stop",
        thread: run.thread,
        run,
        root: run,
      },
      readOnly: false,
    };
    const blocked = await writeSettingTier(
      {
        owner: "toolbar",
        tier: "user",
        path: ["ribbon"],
        value: page("blocked"),
        expectedSha256: ribbonFile().sha256,
      },
      { identity: stoppedPea, services },
    );
    expect(blocked).toMatchObject({
      ok: false,
      status: 409,
      message: expect.stringMatching(/stopped/i),
    });
  });

  test("writeHome first save stages a temp file and publishes it by link without leaving temps (P-040)", () => {
    const user = homes().find((home) => home.tier === "user")!;
    const fileIn = (name: string) =>
      homeFileKind.in(hostState().home({ root: user.root, tier: "user" }), ["Scratch", name]);
    const temps = (path: string) =>
      readdirSync(dirname(path)).filter(
        (n) => n.startsWith(`${basename(path)}.`) && n.endsWith(".tmp"),
      );

    // First save publishes atomically and leaves no temp file beside the target.
    const fresh = fileIn("fresh.json");
    const wrote = storedFiles.writeHome(fresh, '{"a":1}', null);
    expect(wrote).toEqual({
      ok: true,
      sha256: sha256Hex('{"a":1}'),
      priorSha256: null,
      priorBlob: null,
    });
    expect([readFileSync(fresh.path, "utf8"), temps(fresh.path)]).toEqual(['{"a":1}', []]);

    // A file already there is a conflict naming its hash; nothing is touched or staged.
    expect(storedFiles.writeHome(fresh, '{"a":2}', null)).toEqual({
      ok: false,
      kind: "conflict",
      actualSha256: sha256Hex('{"a":1}'),
    });
    expect([readFileSync(fresh.path, "utf8"), temps(fresh.path)]).toEqual(['{"a":1}', []]);

    // Overwrite with matching expectedSha256 succeeds and respects `{ restPrior: false }` (P-022a).
    const updated = storedFiles.writeHome(fresh, '{"a":2}', sha256Hex('{"a":1}'), {
      restPrior: false,
    });
    expect(updated).toEqual({
      ok: true,
      sha256: sha256Hex('{"a":2}'),
      priorSha256: sha256Hex('{"a":1}'),
      priorBlob: null,
    });
    expect([readFileSync(fresh.path, "utf8"), temps(fresh.path)]).toEqual(['{"a":2}', []]);

    // Stale expectedSha256 on an existing file conflicts without altering bytes.
    const raced = fileIn("raced.json");
    writeFileSync(raced.path, "theirs");
    expect(storedFiles.writeHome(raced, "mine", null)).toEqual({
      ok: false,
      kind: "conflict",
      actualSha256: sha256Hex("theirs"),
    });
    expect([readFileSync(raced.path, "utf8"), temps(raced.path)]).toEqual(["theirs", []]);
  });
});
