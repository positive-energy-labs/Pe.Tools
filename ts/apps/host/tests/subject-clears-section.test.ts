import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { documentKeySchema } from "@pe/host-contracts/agent";
import { subjectCode } from "@pe/host-contracts/agent/subject-ref";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { expect, test } from "vite-plus/test";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { openShellState } from "../src/places.ts";

/**
 * M1-f (Chadds, SA 7 -> EX 7): a Keep-below plane cut for one duct system emptied the next one's
 * picture, and came back in every fresh browser. The host's one Place write owns the rule: a
 * subject change (switch, Clear, Pea's patch, an opener, a document move) stores the Place uncut;
 * a plain click and a reload keep the cut.
 */
test("a subject change stores the picture uncut; a click and a reload keep the cut", async () => {
  const root = stateTree(await mkdtemp(join(tmpdir(), "pe-subject-section-")));
  const doc = documentKeySchema.parse("doc:chadds");
  const other = documentKeySchema.parse("doc:cleremont");
  const roster = { documents: [doc, other].map((key) => ({ key, fence: null })) };
  const ids = (...names: string[]) => ({
    kind: "ids",
    ids: names.map((key) => subjectCode({ keyKind: "system-name", key })),
  });
  const cut = {
    preset: "walls",
    section: { kind: "plane", axis: "z", offset: 1.234, keep: "below" },
  };

  let shell = openShellState(root);
  await shell.ingest({ ...roster, sessions: [], lineage: [] });
  const opened = await shell.answer({
    kind: "open-place",
    reads: {},
    requestId: randomUUID(),
    ...shell.issuePlaceTicket(),
    destination: {
      route: "duct-systems",
      document: doc,
      work: null,
      fields: { system: ids("SA 7") },
    },
  });
  if (opened.kind !== "place-saved") throw Error(`open refused: ${JSON.stringify(opened)}`);
  const id = opened.place.id;
  const patch = (fields: Record<string, unknown>) =>
    shell.answer({
      kind: "patch-place",
      reads: {},
      id,
      on: shell.place(id)!.document,
      basis: shell.journal(),
      patch: fields as never,
      at: new Date().toISOString(),
    });
  const stored = () => shell.place(id)!;
  const recut = async () => {
    expect((await patch({ sceneView: cut })).kind).toBe("place-saved");
    expect(stored().fields.sceneView).toEqual(cut);
  };

  await recut();
  // A plain click selects; the cut stays.
  await patch({ selected: [{ kind: "focus", id: "8081605" }] });
  expect(stored().fields.sceneView).toEqual(cut);
  // The same subject written again is no switch.
  await patch({ system: ids("SA 7") });
  expect(stored().fields.sceneView).toEqual(cut);
  // A reload (a fresh host over the same store) keeps the cut while the subject stays.
  shell = openShellState(root);
  await shell.ingest({ ...roster, sessions: [], lineage: [] });
  expect(stored().fields.sceneView).toEqual(cut);

  // The driver's switch: Clear, then the new row. Each is a subject change; the preset stays.
  await patch({ system: null });
  expect(stored().fields.sceneView).toEqual({ preset: "walls", section: null });
  await recut();
  await patch({ system: ids("EX 7") });
  expect(stored().fields).toMatchObject({
    system: ids("EX 7"),
    sceneView: { preset: "walls", section: null },
  });
  // A cut named in the same write as the switch is the mover's own.
  await patch({ system: ids("SA 7"), sceneView: cut });
  expect(stored().fields.sceneView).toEqual(cut);

  // An opener naming another subject on the found Place opens uncut.
  const reopened = await shell.answer({
    kind: "open-place",
    reads: {},
    requestId: randomUUID(),
    ...shell.issuePlaceTicket(),
    destination: {
      route: "duct-systems",
      document: doc,
      work: null,
      fields: { system: ids("EX 7") },
    },
  });
  if (reopened.kind !== "place-saved") throw Error("reopen refused");
  expect(reopened.place.id).toBe(id);
  expect(stored().fields.sceneView).toEqual({ preset: "walls", section: null });

  // A document move resets the subject, so the cut goes with it.
  await recut();
  expect(
    (
      await shell.answer({
        kind: "retarget-place",
        reads: {},
        id,
        document: other,
        at: new Date().toISOString(),
      })
    ).kind,
  ).toBe("place-saved");
  expect(stored().fields).toEqual({ sceneView: { preset: "walls", section: null } });
});
