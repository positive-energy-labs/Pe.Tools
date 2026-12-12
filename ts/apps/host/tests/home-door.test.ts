/**
 * The desktop Homes door on a real temp home, real `pe.db` and real files (ADR 0072 seam 5): a
 * settings save is a `home_write` row by logical address, undo and the Timeline key on `seq`, and
 * an Aperture clear whose T3 apply fails puts the tier file back and says so.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { readTier } from "@pe/host-internal/settings-files";
import { homes } from "@pe/host-contracts/node/product-paths";
import { sha256Hex, writeHome } from "@pe/host-contracts/node/kinds";
import { describe, expect, test } from "vite-plus/test";
import { bindT3ProviderInstances, saveApertureGateway } from "../src/aperture-gateway.ts";
import { homeFileKind, homeWriteLog } from "../src/home-apply.ts";
import { hostState } from "../src/host-ownership.ts";
import { homeWriteTimelineSource, writeSettingTier } from "../src/tiered-settings.ts";

const human = { kind: "human", via: "local" } as const;
const page = (name: string) => `page:@pages/${name}`;
const save = (value: string, expectedSha256: string | null) =>
  writeSettingTier(
    { owner: "toolbar", tier: "user", path: ["ribbon"], value, expectedSha256 },
    { caller: human },
  );
const ribbonFile = () => readTier("user", "toolbar", null);
const timeline = () => homeWriteTimelineSource.read([], "human", [], ["toolbar"]);

describe("desktop Homes door", () => {
  test("A -> B -> A settings saves are three seq-keyed writes, undone one seq at a time", async () => {
    const user = homes().find((home) => home.tier === "user")!;
    const first = await save(page("a"), null);
    expect(first.ok).toBe(true);
    const second = await save(page("b"), ribbonFile().sha256);
    const third = await save(page("a"), ribbonFile().sha256);
    expect([second.ok, third.ok]).toEqual([true, true]);
    // No OS path is recorded: the row names the file by its home id and relative path.
    const log = await homeWriteLog();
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

    await homeWriteTimelineSource.step("undo", before.undo!.ref, human);
    expect((ribbonFile().json as { ribbon: string }).ribbon).toBe(page("b"));
    const middle = await timeline();
    expect(middle.undo).toMatchObject({ ref: { homeWrite: 2 }, refusal: null });
    await homeWriteTimelineSource.step("undo", middle.undo!.ref, human);
    expect((ribbonFile().json as { ribbon: string }).ribbon).toBe(page("a"));
    // A first save undoes to absence.
    await homeWriteTimelineSource.step("undo", (await timeline()).undo!.ref, human);
    expect(ribbonFile().sha256).toBeNull();
    expect((await homeWriteLog()).map((w) => [w.seq, w.undoneBySeq, w.undoOfSeq])).toEqual([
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

  test("a hand edit after a save refuses its undo and writes nothing", async () => {
    const wrote = await save(page("c"), ribbonFile().sha256);
    expect(wrote.ok).toBe(true);
    const path = ribbonFile().path!;
    const { writeFileSync } = await import("node:fs");
    writeFileSync(path, '{"ribbon":"edited by hand"}\n');
    const current = await timeline();
    expect(current.undo?.refusal).toBeNull();
    await expect(homeWriteTimelineSource.step("undo", current.undo!.ref, human)).rejects.toThrow(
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
      { managedBy: "PUT /pe/aperture", caller: human },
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
      const answer = await saveApertureGateway({ gateway: null });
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
    const log = await homeWriteLog();
    const last = log.at(-1)!;
    expect(last.undoOfSeq).toBe(log.at(-2)!.seq);
    expect(join(...last.at.relPath.split("/"))).toBe(join("Settings", "aperture.json"));
  });

  test("writeHome first save stages a temp file and publishes it by link, never onto the target", () => {
    const user = homes().find((home) => home.tier === "user")!;
    const fileIn = (name: string) =>
      homeFileKind.in(hostState().home({ root: user.root, tier: "user" }), ["Scratch", name]);
    const temps = (path: string) =>
      readdirSync(dirname(path)).filter(
        (n) => n.startsWith(`${basename(path)}.`) && n.endsWith(".tmp"),
      );

    // Staged runs while every byte sits in the temp file and the target does not exist yet.
    const fresh = fileIn("fresh.json");
    const seen: unknown[] = [];
    const wrote = writeHome(fresh, '{"a":1}', null, (write) => {
      const [temp] = temps(fresh.path);
      seen.push(
        existsSync(fresh.path),
        readFileSync(join(dirname(fresh.path), temp!), "utf8"),
        write,
      );
    });
    expect(seen).toEqual([false, '{"a":1}', { sha256: sha256Hex('{"a":1}'), priorSha256: null }]);
    expect(wrote).toEqual({
      ok: true,
      sha256: sha256Hex('{"a":1}'),
      priorSha256: null,
      priorBlob: null,
    });
    expect([readFileSync(fresh.path, "utf8"), temps(fresh.path)]).toEqual(['{"a":1}', []]);

    // A file already there is a conflict naming its hash; nothing is staged or touched.
    let stagedTaken = false;
    expect(writeHome(fresh, '{"a":2}', null, () => void (stagedTaken = true))).toEqual({
      ok: false,
      kind: "conflict",
      actualSha256: sha256Hex('{"a":1}'),
    });
    expect([stagedTaken, readFileSync(fresh.path, "utf8"), temps(fresh.path)]).toEqual([
      false,
      '{"a":1}',
      [],
    ]);

    // A creator landing after staging wins: the link fails EEXIST, its bytes stay, the temp goes.
    const raced = fileIn("raced.json");
    expect(writeHome(raced, "mine", null, () => writeFileSync(raced.path, "theirs"))).toEqual({
      ok: false,
      kind: "conflict",
      actualSha256: sha256Hex("theirs"),
    });
    expect([readFileSync(raced.path, "utf8"), temps(raced.path)]).toEqual(["theirs", []]);

    // A throw from staged publishes nothing and leaves no temp file.
    const refused = fileIn("refused.json");
    expect(() =>
      writeHome(refused, "x", null, () => {
        throw new Error("record failed");
      }),
    ).toThrow("record failed");
    expect([existsSync(refused.path), temps(refused.path)]).toEqual([false, []]);
  });
});
