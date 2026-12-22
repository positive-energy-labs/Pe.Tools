import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { documentKeySchema } from "@pe/host-contracts/agent";
import { subjectCode } from "@pe/host-contracts/agent/subject-ref";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { expect, test } from "vite-plus/test";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { openShellState } from "../src/places.ts";

test("a subject change stores the picture uncut and fit; a click and a reload keep both", async () => {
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
  const orbit = { kind: "orbit", yaw: 30, elev: 45, zoom: 2, pivot: [14.6, 59.4, 0] };
  const uncut = { preset: "walls", section: null };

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
  const kept = () => expect(stored().fields).toMatchObject({ sceneView: cut, viewport: orbit });
  const framed = () => {
    expect(stored().fields.sceneView).toEqual(uncut);
    expect(stored().fields.viewport).toBeUndefined();
  };
  const recut = async () => {
    expect((await patch({ sceneView: cut, viewport: orbit })).kind).toBe("place-saved");
    kept();
  };

  await recut();
  await patch({ selected: [{ kind: "focus", id: "8081605" }] });
  kept();
  await patch({ system: ids("SA 7") });
  kept();
  shell = openShellState(root);
  await shell.ingest({ ...roster, sessions: [], lineage: [] });
  kept();

  await patch({ system: null });
  framed();
  await recut();
  await patch({ system: ids("EX 7") });
  expect(stored().fields.system).toEqual(ids("EX 7"));
  framed();
  await patch({ system: ids("SA 7"), sceneView: cut, viewport: orbit });
  kept();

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
  framed();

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
  expect(stored().fields).toEqual({ sceneView: uncut });
});
