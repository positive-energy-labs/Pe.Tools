import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, renameSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join } from "node:path";
import { expect, test } from "vite-plus/test";
import { withRevit, type Proof } from "./src/with-revit.ts";
import {
  activity,
  DUCT,
  HELD,
  MOVE,
  MOVED_BY,
  NEW_CENTRAL,
  RELOAD_LATEST,
  revitDoors,
  RUN,
  samePath,
  seedModels,
  sha,
  timeline,
  TOOLBAR_CLOSE,
  type Seeded,
} from "./worksharing.inputs.ts";

type Opened = Awaited<ReturnType<Parameters<Parameters<typeof withRevit>[1]>[0]["open"]>>;
const want = { year: 2026, model: "snowdon-26" } as const;
interface Duct {
  readonly start: number[];
  readonly min: number[];
  readonly max: number[];
  readonly central: string | null;
}

const ductIn = ({ script }: Opened, { lone }: Seeded) =>
  script<Duct>(DUCT, { input: { id: lone } });
const heal = ({ left, right }: Seeded) => ({
  kind: "duct-heal" as const,
  ductHeal: {
    groups: [
      { group: "gap", items: [{ key: "gap", kind: "join" as const, end: left, other: right }] },
    ],
  },
});
const forked = async ({ host, doc }: Opened, name: string) => {
  const { alternativeId, revision } = await host.run("alternatives.fork", {
    document: doc.key,
    name,
  });
  return { id: alternativeId, revision };
};
async function healsWithoutATrace(
  copy: Opened,
  made: Seeded,
  alternative: { id: string; revision: number },
) {
  const before = await copy.script(HELD);
  const ran = await copy.host.run("rehearsal.run", { ...heal(made), alternative });
  expect(ran.state).toBe("confirmed");
  expect(ran.ductHeal?.counts.planned).toBe(1);
  expect(ran.createdUniqueIds).not.toEqual([]);
  expect(await copy.script(HELD)).toEqual(before);
}

async function saveWithoutWorksets(
  p: Proof,
  doors: ReturnType<typeof revitDoors>,
  source: string,
  out: string,
) {
  const opened = (await p.host.run("instances.open", {
    source,
    into: { session: { id: p.revit.launchId } },
    copy: false,
    detach: true,
    worksets: "discard",
  })) as { document: Awaited<ReturnType<typeof doors.rows>>[number] };
  const { openIncarnationId } = opened.document.fence;
  let saved = false;
  try {
    await doors.save(opened.document.key.id, { kind: "save-as", out });
    saved = true;
  } finally {
    const row = (await doors.rows()).find(
      ({ fence }) => fence.openIncarnationId === openIncarnationId,
    );
    if (row) {
      if (saved) await doors.close(row.key.id);
      else
        await p.revit.client.closeDocument({
          documentKeyId: row.key.id,
          expectedFence: row.fence,
          saveChanges: false,
        });
    }
  }
}

test(
  "two people see one move the same way after a sync, and a rehearsal leaves no trace",
  withRevit(want, async (p) => {
    const { file, made } = await seedModels(p);
    const a = await p.open(file.a);
    const b = await p.open(file.b);
    const doors = revitDoors(p, a.host, a.script);
    const [seenByA, seenByB] = [await ductIn(a, made), await ductIn(b, made)];
    for (const local of [seenByA, seenByB])
      expect(samePath(local.central, file.central)).toBe(true);
    expect(seenByB.start).toEqual(seenByA.start);

    const never = { before: randomUUID(), after: randomUUID() };
    const strangers = await a.host.run("document.sync.compare", never);
    expect(strangers.status).toBe("gap");
    for (const { reason } of strangers.gaps)
      expect(reason).toMatch(/not workshared.*can be compared/s);
    const history = () => timeline(a.host, a.doc.key);
    expect((await history()).syncGap).toContain("No sync history yet");

    const sweep = async ({ host, doc }: Opened) => {
      const got = await host.run("space.query", {
        documentKey: doc.key,
        question: {
          kind: "sweep",
          sweep: {
            region: { kind: "box", box: [-2, -8, 8, 22, 12, 12] },
            polyline: [RUN.from, RUN.to],
            widthFt: RUN.sizeFt,
            heightFt: RUN.sizeFt,
            clearanceFt: 0,
            filter: {
              exclusions: made.run.map((subjectUniqueId) => ({
                documentKey: doc.key,
                placement: { hostDocumentKey: doc.key, linkUniqueId: null },
                subjectUniqueId,
              })),
            },
          },
        },
      });
      if (got.kind !== "sweep" || !got.answer) throw Error(`No sweep: ${JSON.stringify(got.gap)}`);
      const { verdict, obstructions } = got.answer;
      return { asOf: got.asOf, verdict, first: obstructions[0]?.handle.uniqueId };
    };
    const clear = { asOf: "now", verdict: "full-clear", first: undefined };
    const blocked = { asOf: "now", verdict: "full-blocked", first: made.lone };

    const began = Date.now();
    const day = (sources?: Parameters<typeof activity>[1]["sources"]) =>
      activity(a.host, { fromMs: began, toMs: Date.now() + 1, sources });
    await doors.edit(file.a);
    await doors.save(file.a);
    await doors.save(file.a, { kind: "central" });
    expect(await sweep(a)).toEqual(clear);
    await a.script(MOVE, { input: { id: made.lone, by: MOVED_BY } });
    await doors.save(file.a, { kind: "central" });

    const syncs = async () =>
      (await day(["sync"])).rows.flatMap((row) =>
        row.source === "sync" && row.document === a.doc.key ? [row] : [],
      );
    await expect.poll(async () => (await syncs()).length, { timeout: 120_000 }).toBe(2);
    const synced = await syncs();
    const good = { status: "succeeded", captureOutcome: "captured" };
    expect(synced).toMatchObject([good, good]);

    const { rows, next } = await day(["action", "save", "sync"]);
    expect(next).toBeNull();
    expect(new Set(rows.map(({ source }) => source))).toEqual(new Set(["action", "save", "sync"]));
    expect(rows.some((row) => row.source === "save" && row.document === a.doc.key)).toBe(true);
    const actions = rows.flatMap((row) => (row.source === "action" ? [row] : []));
    expect(actions.filter(({ key }) => key === "instances.save")).toHaveLength(3);
    const scripts = actions.filter(
      ({ key, document }) => key === "scripting.execute" && document === a.doc.key,
    );
    const ran = { state: "succeeded", label: "proof.cs" };
    expect(scripts).toMatchObject([ran, ran]);
    const [{ id, key, state, label }] = scripts as [(typeof scripts)[number]];
    const receipts = await (await a.host.fetch(new URL(`/actions?id=${id}`, a.host.url))).json();
    expect(receipts).toMatchObject([{ id, key, state, input: { sourceName: label } }]);

    const { events, syncGap } = await history();
    expect(syncGap).toBeNull();
    expect(events.flatMap(({ target }) => (target?.kind === "sync" ? [target.id] : []))).toEqual(
      synced.map((row) => row.id),
    );

    const whole = await day();
    const attention = whole.rows.flatMap((row) =>
      row.source === "attention" ? [row.event.kind] : [],
    );
    expect(new Set(attention)).toEqual(new Set(["unknown"]));
    expect(whole.coverage).toMatchObject({ foregroundMs: 0, trayCutoffMs: whole.asOfMs });

    const [before, after] = synced.map((row) => row.id) as [string, string];
    const compared = await a.host.run("document.sync.compare", { before, after });
    expect(compared).toMatchObject({ status: "compared", arrived: [], departed: [] });
    expect(compared.moved.map(({ uniqueId }) => uniqueId)).toEqual([made.lone]);
    const { from, to } = compared.moved[0]!;
    if (!from || !to) throw Error("The comparison names no boxes.");
    for (const [axis, by] of MOVED_BY.entries()) {
      const side = (["minX", "minY", "minZ"] as const)[axis]!;
      expect(to[side] - from[side]).toBeCloseTo(by, 3);
    }

    expect(await sweep(a)).toEqual(blocked);
    const moved = await ductIn(a, made);
    for (const axis of [0, 1, 2]) {
      expect(moved.min[axis]).toBeLessThan(
        Math.max(RUN.from[axis]!, RUN.to[axis]!) + RUN.sizeFt / 2,
      );
      expect(moved.max[axis]).toBeGreaterThan(
        Math.min(RUN.from[axis]!, RUN.to[axis]!) - RUN.sizeFt / 2,
      );
    }
    expect(await sweep(b)).toEqual(clear);
    expect(await ductIn(b, made)).toEqual(seenByB);
    await b.script(RELOAD_LATEST);
    const reloaded = await ductIn(b, made);
    for (const [axis, by] of MOVED_BY.entries())
      expect(reloaded.start[axis]! - seenByB.start[axis]!).toBeCloseTo(by, 3);
    expect(await sweep(b)).toEqual(blocked);

    const held = await a.script(HELD);
    const onLocal = await forked(a, "Join the gap");
    const refused = await a.host.run("rehearsal.run", { ...heal(made), alternative: onLocal });
    expect(refused.state).toBe("refused");
    for (const words of ["Nothing ran", "instances.open", "copy: true", "worksets: discard"])
      expect(refused.reason).toContain(words);
    expect(await a.script(HELD)).toEqual(held);

    const plain = await p.open(file.plain);
    const options = () => plain.host.run("alternatives.list", { document: plain.doc.key });
    expect(await options()).toEqual({ alternatives: [] });
    const { id: alternativeId } = await forked(plain, "One bay over");
    const { revision } = await plain.host.run("alternatives.edit", {
      alternativeId,
      expectedRevision: 0,
      edits: [
        {
          id: "main-b",
          kind: "add",
          shape: {
            category: "Ducts",
            run: {
              start: [0, 20, 10],
              end: [20, 20, 10],
              profile: { kind: "round", diameterFt: 1 },
            },
          },
        },
      ],
    });
    const sides = await plain.host.run("decision.compare", {
      document: plain.doc.key,
      left: { kind: "live" },
      right: { kind: "alternative", alternativeId },
    });
    expect(JSON.stringify(sides.right.work)).toContain("main-b");
    expect(JSON.stringify(sides.left.work)).not.toContain("main-b");
    expect((await options()).alternatives).toMatchObject([{ alternativeId, latest: revision }]);
    await healsWithoutATrace(plain, made, { id: alternativeId, revision });
  }),
);

test(
  "the copy a refused rehearsal asks for, saved without worksets, takes the same rehearsal",
  withRevit(want, async (p) => {
    const { file, made } = await seedModels(p);
    const out = join(p.folder, "proof-stripped.rvt");
    const doors = revitDoors(p, p.host, p.script);
    await saveWithoutWorksets(p, doors, file.a, out);
    const copy = await p.open(out);
    expect((await ductIn(copy, made)).central).toBeNull();
    await healsWithoutATrace(copy, made, await forked(copy, "Join the gap"));
  }),
);

const windows = (command: string) =>
  execFileSync("powershell", ["-NoProfile", "-Command", command], {
    encoding: "utf8",
    timeout: 60_000,
  });

const shareOf = (file: string) => `\\\\${hostname()}\\${file[0]}$`;
type Mapped = (path: string) => string;

async function throughMappedDrive(use: (mapped: Mapped) => Promise<void>, file: string) {
  const taken = windows("(Get-PSDrive -PSProvider FileSystem).Name");
  const letter = ["X", "W", "V", "U", "T", "S"].find((name) => !taken.split(/\s+/).includes(name));
  const share = `-LocalPath ${letter}: -RemotePath '${shareOf(file)}'`;
  windows(`New-SmbMapping ${share} -Persistent $false -ErrorAction Stop`);
  try {
    await use((path) => `${letter}${path.slice(1)}`);
  } finally {
    windows(`Remove-SmbMapping -LocalPath ${letter}: -Force -UpdateProfile:$false`);
  }
}

test(
  "no door but a sync writes a central, each refusal names a way on, and ordinary files save",
  withRevit({ ...want, host: { web: true } }, async (p) => {
    const { file } = await seedModels(p);
    const { central } = file;
    const plain = await p.open(file.plain);
    const { host, script } = plain;
    const doors = revitDoors(p, host, script);
    const { launchId } = p.revit;
    const inFolder = (name: string) => join(p.folder, `proof-${name}.rvt`);

    async function writes(path: string, how: "save" | "sync" | "close", bytes = path) {
      await doors.edit(path);
      const before = [sha(bytes), sha(central)];
      if (how === "close") await doors.close(path, "keep");
      else await doors.save(path, { kind: how === "sync" ? "central" : "self" });
      const changed = [sha(bytes) !== before[0], sha(central) !== before[1]];
      expect(changed, `${how} ${path}: itself, its central`).toEqual([true, how === "sync"]);
    }

    const tried: string[] = [];
    const wrong: object[] = [];
    type Send = () => Promise<{ message: string }>;
    async function refuses(door: string, path: string, send: Send, bytes = path) {
      const before = sha(bytes);
      const { message } = await send();
      tried.push(door);
      const row = {
        namesSaveAs: /save as/i.test(message),
        wrote: sha(bytes) !== before,
        keepsEdit: await doors.modified(path),
      };
      if (!row.namesSaveAs || row.wrote || !row.keepsEdit) wrong.push({ door, ...row, message });
    }
    const refusesSave = async (door: string, path: string, bytes?: string) => {
      const save = await doors.saving(path);
      await refuses(door, path, () => host.refuses("instances.save", save), bytes);
    };
    const refusesClose = async (door: string, path: string) => {
      const close = await doors.closing(path, "keep");
      await refuses(door, path, () => host.refuses("instances.close", close));
    };

    await p.open(file.a);
    await writes(file.a, "save");
    await doors.edit(file.a);
    const settings = await p.page(`/settings?section=revit&session=${launchId}`);
    const synced = sha(central);
    await settings.click({ role: "button", name: "sync" });
    await expect.poll(settings.text).toContain("unsaved edits, saved first");
    await settings.click({ role: "button", name: "sync with central" });
    await expect.poll(settings.text, { timeout: 120_000 }).toContain("Synced with central.");
    expect(sha(central), "a sync shows that the hash sees a write").not.toBe(synced);
    expect(await doors.modified(file.a)).toBe(false);
    await writes(file.a, "save");
    await writes(file.a, "close");

    for (const how of ["sync", "close"] as const) {
      const path = inFolder(`new-local-${how}`);
      await doors.newLocal(central, path);
      await p.open(path);
      await writes(path, how);
      if (how === "sync") await doors.close(path);
    }
    await throughMappedDrive(async (mapped) => {
      const path = mapped(file.a);
      await doors.openRaw(path, async () => {
        for (const how of ["save", "sync", "close"] as const) await writes(path, how, file.a);
      });
    }, file.a);

    const copy = inFolder("plain-copy");
    copyFileSync(file.plain, copy);
    await p.open(copy);
    const stripped = inFolder("stripped");
    await saveWithoutWorksets(p, doors, file.b, stripped);
    await p.open(stripped);
    for (const path of [copy, stripped])
      for (const how of ["save", "close"] as const) await writes(path, how);

    const untouched = sha(central);
    async function opens(door: string, detach: boolean, open: () => Promise<unknown>) {
      const had = new Set((await doors.rows()).map(({ fence }) => fence.openSequence));
      const fresh = async () =>
        (await doors.rows()).filter(({ fence }) => !had.has(fence.openSequence));
      await open();
      await expect.poll(async () => (await fresh()).length, { timeout: 300_000 }).toBe(1);
      const [{ key }] = (await fresh()) as [Awaited<ReturnType<typeof fresh>>[number]];
      await doors.close(key.id);
      expect([key.isDetached, key.isCentral], door).toEqual([detach, false]);
      if (!detach) {
        console.log(`${door} made this local, and this proof leaves it: ${key.modelPath}`);
        expect(samePath(key.modelPath, central)).toBe(false);
        expect(samePath(key.centralPath, central)).toBe(true);
      }
      expect(sha(central)).toBe(untouched);
    }
    const desk = await p.page("/settings?desk=whole");
    const review = "dialog, [role=dialog]";
    for (const choice of ["Attached", "Detached"])
      await opens(`Desk, ${choice}`, choice === "Detached", async () => {
        await desk.type({ role: "textbox", name: "Find a Revit model" }, central);
        const name = `Open ${basename(central)} in Revit 2026 · ${launchId}`;
        await desk.click({ role: "button", name });
        await expect.poll(desk.text).toContain(`Opens ${central} in`);
        if (choice === "Detached") {
          await desk.click({ role: "radio", name: choice, within: review });
          await expect.poll(desk.text).toContain(`Opens a detached copy of ${central}`);
        }
        await desk.click({ role: "button", name: "Open", within: review });
      });
    const asked = { source: central, into: { session: { id: launchId } } };
    const openings = (await doors.rows()).length;
    expect((await host.refuses("instances.open", asked)).message).toContain("copy:false");
    expect(await doors.rows()).toHaveLength(openings);
    await opens("Pea", false, () => host.run("instances.open", { ...asked, copy: false }));

    const another = inFolder("new-central");
    const kept = await p.open(file.b, { detach: true });
    expect(await kept.script(NEW_CENTRAL, { input: { path: another } })).toBe(true);
    await doors.edit(another);
    await refusesSave("save a new central", another);
    await refusesClose("close a new central", another);
    await doors.close(another);

    const orphan = inFolder("orphan");
    await doors.newLocal(central, orphan);
    await p.open(orphan);
    await doors.edit(orphan);
    const away = inFolder("renamed-away");
    renameSync(central, away);
    try {
      await refusesSave("save a new local, its central gone", orphan);
    } finally {
      renameSync(away, central);
    }
    await doors.close(orphan);

    await p.open(central);
    await doors.edit(central);
    await refusesSave("save", central);
    await refusesClose("close", central);
    const input = { path: central, key: (await doors.document(central)).key };
    const toolbar = await script<{ offered: string[]; said: string[] }>(TOOLBAR_CLOSE, { input });
    expect(toolbar.offered).toEqual(["DiscardAndReleaseUnchanged"]);
    expect(toolbar.said).toHaveLength(3);
    for (const message of toolbar.said)
      await refuses("toolbar close", central, async () => ({ message }));
    expect(sha(central)).toBe(untouched);
    await settings.click({ role: "button", name: "stop" });
    await expect.poll(settings.text).toContain("Save and stop saves each edited document");
    expect(await settings.text()).toMatch(/proof-central[^:]*: unsaved edits/);
    await settings.press("Escape");
    await expect.poll(settings.text).not.toContain("Save and stop saves each edited document");
    const keep = { session: doors.session, unsaved: "keep" as const };
    for (const door of ["reset", "restart", "stop"] as const)
      await refuses(door, central, () => host.refuses(`instances.${door}`, keep));
    await doors.close(central);

    const savesByAnotherName = (path: string) =>
      doors.openRaw(path, async () => {
        await doors.edit(path);
        await refusesSave(`save ${path}`, path, central);
      });
    await throughMappedDrive((mapped) => savesByAnotherName(mapped(central)), central);
    await savesByAnotherName(shareOf(central) + central.slice(2));

    expect(sha(central)).toBe(untouched);
    expect(tried).toHaveLength(13);
    expect(wrong).toEqual([]);
  }),
);
