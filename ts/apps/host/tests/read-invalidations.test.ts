import { fixtureDocumentKey } from "../../../packages/host-contracts/tests/agent/document-fixture.ts";
import { memoryLanding } from "@pe/runtime";
import { RouteWorkspace } from "@pe/runtime";
import { expect, test, vi } from "vite-plus/test";
import { hostMarks } from "../src/document-marks.ts";
import { readInvalidations } from "../src/reads/invalidations.ts";
import { Publications } from "../src/reads/publications.ts";

test("old read inputs stop observing marks and cannot reuse an evicted basis", () => {
  let observe = () => {};
  const changedAt = vi.fn(() => null);
  const marks = hostMarks({
    changedAt,
    subscribe: (listener) => {
      observe = () => listener([]);
      return () => {};
    },
  });
  const workspace = new RouteWorkspace({
    registrations: [],
    store: {
      getState: async () => null,
      ...memoryLanding(),
      moveState: async () => false,
      setState: async () => {},
    },
  });
  const inputs = readInvalidations(workspace, marks, false, new Publications());
  const ref = fixtureDocumentKey("s/old");
  try {
    const original = inputs.revision("document-mark", ref);
    for (let i = 0; i < 4096; i++) inputs.revision("file:settings", { i });
    changedAt.mockClear();
    observe();
    expect(changedAt).not.toHaveBeenCalled();
    expect(inputs.revision("document-mark", ref)).toBeGreaterThan(original);
  } finally {
    inputs.close();
  }
});
