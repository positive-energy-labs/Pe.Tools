import { memoryLanding, RouteWorkspace, type RouteDocumentStore } from "@pe/runtime";
import { expect, test } from "vite-plus/test";
import { bindWork, documentKeySchema } from "@pe/host-contracts/agent";
import { fansRouteState } from "@pe/fans-contract/fans";
import storedCapture from "./fixtures/fans-29e4d97e.json" with { type: "json" };

const key = bindWork("fans", documentKeySchema.parse("project:file:c:/test.rvt"));
const { calculation: _retired, ...doc } = storedCapture.doc;
const current = { ...storedCapture, doc, history: [] };
const read = (value: unknown) => {
  const writes: Parameters<RouteDocumentStore["setState"]>[0][] = [];
  const routes = new RouteWorkspace({
    registrations: [{ spec: fansRouteState }],
    store: {
      ...memoryLanding(),
      moveState: async () => {
        throw Error("Reading stored Work must never rekey it");
      },
      getState: async () => value,
      setState: async (write) => {
        writes.push(write);
      },
    },
  });
  return { result: routes.read(key, "fans"), writes };
};

test("stored Fans Work still reads its flows through the current decoder", async () => {
  const { result, writes } = read(current);
  expect(await result).toMatchObject({ doc });
  expect(writes).toEqual([]);
});

test.each([{}, [], null, { edit: { value: 12, by: "human" } }, { future: 1 }, 0, false, ""])(
  "stored Fans Work with a retired calculation field reads as absent: %j",
  async (calculation) => {
    const value = { ...current, doc: { ...doc, calculation } };
    const { result, writes } = read(value);
    expect(await result).toBeNull();
    expect(writes).toEqual([
      expect.objectContaining({
        value: null,
        rejected: { value, reason: expect.stringContaining("calculation") },
      }),
    ]);
  },
);

test("a rejected Work root passes the original value to the store", async () => {
  const value = { ...current, doc: 12 };
  const { result, writes } = read(value);
  expect(await result).toBeNull();
  expect(writes).toEqual([
    expect.objectContaining({
      value: null,
      rejected: { value, reason: expect.stringContaining("expected object") },
    }),
  ]);
});

test.each(["per-room-share", {}, [], null])(
  "an unknown staged flow field rejects the Work record as a whole: %j",
  async (basis) => {
    const flow = doc.flows["UniqueId:abc-1"];
    const value = {
      ...current,
      doc: {
        ...doc,
        flows: {
          ...doc.flows,
          "UniqueId:bad": { edit: { ...flow.edit, basis } },
        },
      },
    };
    const { result, writes } = read(value);
    expect(await result).toBeNull();
    expect(writes).toEqual([
      expect.objectContaining({
        value: null,
        rejected: { value, reason: expect.stringContaining("basis") },
      }),
    ]);
  },
);
