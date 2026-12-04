import { memoryLanding } from "@pe/runtime";
import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { bindWork, documentKeySchema, resolveValue } from "@pe/agent-contracts";
import { fansRouteState } from "@pe/fans-contract/fans";
import { RouteWorkspace, type RouteDocumentStore } from "@pe/runtime";
import storedCapture from "./fixtures/fans-29e4d97e.json" with { type: "json" };
import qualifiedCapture from "./fixtures/fans-cellkey.json" with { type: "json" };

const key = bindWork("fans", documentKeySchema.parse("project:file:c:/test.rvt"));
// Replay the captured document defects under the current Work identity.
const bindHistory = <T extends { history: { write: object }[] }>(capture: T) => ({
  ...capture,
  history: capture.history.map((record) => ({
    ...record,
    write: { ...record.write, key },
  })),
});
const stored = bindHistory(storedCapture);
const qualified = bindHistory(qualifiedCapture);
const moveState = async () => {
  throw Error("Reading stored Work must never rekey it");
};

test.each(
  [{}, [], null, { edit: { value: 12, by: "human" } }, { future: 1 }, 0, false, ""].map(
    (calculation) => ({ calculation }),
  ),
)(
  "stored fans Work preserves flows across an unknown calculation key: %j",
  async ({ calculation }) => {
    let saved: unknown = { ...stored, doc: { ...stored.doc, calculation } };
    const reasons: string[] = [],
      kept: unknown[] = [];
    const store: RouteDocumentStore = {
      ...memoryLanding(),
      moveState,
      getState: async () => saved,
      setState: async ({ value, reason }) => {
        if (value === null) {
          reasons.push(reason!);
          kept.push(saved);
        }
        saved = value;
      },
    };
    const options = { registrations: [{ spec: fansRouteState }], store };
    const read = await new RouteWorkspace(options).read(key, "fans");
    expect(read?.doc).toEqual(fansRouteState.schema.parse({ flows: stored.doc.flows }));
    expect(read?.doc).not.toHaveProperty("calculation");
    const empty =
      calculation === null || (typeof calculation === "object" && !Object.keys(calculation).length);
    expect(reasons).toHaveLength(empty ? 0 : 1);
    if (!empty) expect(reasons[0]).toContain("calculation");
    if (!empty) expect(kept[0]).toMatchObject({ doc: { calculation } });
    expect(await new RouteWorkspace(options).read(key, "fans")).toEqual(read);
    expect(reasons).toHaveLength(empty ? 0 : 1);
  },
);

test("unknown nested key beside an invalid cell preserves the other cells with one notice", async () => {
  let saved: unknown = {
    ...stored,
    doc: {
      ...stored.doc,
      calculation: { future: 1 },
      flows: { ...stored.doc.flows, "UniqueId:bad": { edit: { value: "bad", by: "human" } } },
      writeIntent: { future: { value: 1 } },
    },
  };
  const reasons: string[] = [];
  const routes = new RouteWorkspace({
    registrations: [{ spec: fansRouteState }],
    store: {
      ...memoryLanding(),
      moveState,
      getState: async () => saved,
      setState: async ({ value, reason }) => {
        if (value === null) reasons.push(reason!);
        saved = value;
      },
    },
  });
  expect(await routes.read(key, "fans")).toMatchObject({
    doc: {
      flows: { ...stored.doc.flows, "UniqueId:bad": { invalid: expect.any(String) } },
      writeIntent: {},
    },
  });
  expect(reasons).toHaveLength(1);
  for (const name of ["calculation", "writeIntent/future", "flows/UniqueId:bad"])
    expect(reasons[0]).toContain(name);
  expect(reasons[0]).not.toContain("flows/UniqueId:abc-1");
  expect(reasons[0]).not.toContain(". : ");
});
test("whole-record root failures have no empty-path notice prefix", async () => {
  const reasons: string[] = [];
  const routes = new RouteWorkspace({
    registrations: [{ spec: { ...fansRouteState, schema: z.strictObject({}) } }],
    store: {
      ...memoryLanding(),
      moveState,
      getState: async () => ({ ...stored, doc: 12 }),
      setState: async ({ reason }) => {
        reasons.push(reason!);
      },
    },
  });
  expect(await routes.read(key, "fans")).toBeNull();
  expect(reasons).toEqual([expect.stringMatching(/^Invalid input:/)]);
});
test.each(["per-room-share", {}, [], null].map((basis) => ({ basis })))(
  "unknown in-cell basis invalidates only its cell: %j",
  async ({ basis }) => {
    const bad = { edit: { ...qualified.doc.flows["UniqueId:abc-1"].edit, basis } },
      neighbor = stored.doc.flows["UniqueId:abc-1"];
    let saved: unknown = {
        ...qualified,
        doc: { ...qualified.doc, flows: { "UniqueId:abc-1": bad, "UniqueId:neighbor": neighbor } },
      },
      kept: unknown;
    const original = structuredClone(saved),
      reasons: string[] = [];
    const options = {
      registrations: [{ spec: fansRouteState }],
      store: {
        ...memoryLanding(),
        moveState,
        getState: async () => saved,
        setState: async ({ value, reason }: Parameters<RouteDocumentStore["setState"]>[0]) => {
          if (value === null) {
            reasons.push(reason!);
            kept = structuredClone(saved);
          }
          saved = value;
        },
      },
    };
    const read = await new RouteWorkspace(options).read(key, "fans"),
      doc = fansRouteState.schema.parse(read?.doc),
      cell = doc.flows["UniqueId:abc-1"]!;
    expect(cell).toEqual({ invalid: expect.any(String) });
    expect(
      resolveValue({
        Work: {
          value: cell.edit?.value,
          invalid: cell.invalid,
          author: cell.edit?.by ?? null,
          ref: "work:flows/UniqueId:abc-1",
        },
        model: { value: 999, author: null, ref: "model" },
      }),
    ).toMatchObject({ status: "invalid", value: null, source: "Work" });
    expect(doc.flows["UniqueId:neighbor"]).toEqual(neighbor);
    expect(reasons).toEqual([expect.stringContaining("flows/UniqueId:abc-1 by human")]);
    expect(reasons[0]).not.toContain("neighbor");
    expect(kept).toEqual(original);
    expect(await new RouteWorkspace(options).read(key, "fans")).toEqual(read);
    expect(reasons).toHaveLength(1);
  },
);
