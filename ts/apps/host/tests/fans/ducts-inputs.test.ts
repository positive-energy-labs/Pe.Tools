import { fixtureDocumentKey } from "../../../../packages/agent-contracts/tests/document-fixture.ts";
import { stateFixture } from "../../../../tests/isolated-home/storage.ts";
import { mkdtemp } from "../../../../tests/isolated-home/storage.ts";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addressSchema, bindWork } from "@pe/agent-contracts";
import { product as ductSystems } from "@pe/duct-systems-contract/product";
import { ductsDesign } from "@pe/duct-systems-contract/ducts";
import { ductsDocumentSchema } from "@pe/ducts-contract/system-work";
import { neutralFansWork, fansDocumentSchema } from "@pe/fans-contract/fans";
import { type DuctsCalcEdits } from "@pe/ducts-contract/duct-inputs";
import { RouteWorkspace } from "@pe/runtime";
import { nodeOf } from "@pe/ducts-domain/test-snapshot";
import { expect, test } from "vite-plus/test";
import { fileRouteDocumentStore } from "../../src/route-document-store.ts";
import { editPatches, workLayer } from "@pe/ducts-host/ducts-inputs";
import { criteriaLayer } from "@pe/ducts-contract/duct-inputs";
import { resolveInputs, type WorkLayer } from "@pe/fans-domain/calc/index";
import { elementSubject } from "@pe/ducts-domain/work-subject";
import { TEST_FIRM } from "@pe/ducts-domain/test-inputs";
import { fanWriteCells } from "@pe/ducts-domain/staged";
import { snapshot } from "@pe/ducts-domain/test-fixture";

test("joined Fans edits reach the input layer", () => {
  const fans = fansDocumentSchema.parse({
    flows: { "UniqueId:fixture%3a4": { edit: { value: 250, by: "human" } } },
    terminalDrops: { "UniqueId:fixture%3a4": { edit: { value: { inWg: 0.27 }, by: "human" } } },
  });
  const joined = ductsDesign(ductsDocumentSchema.parse({}), fans);
  const layer = workLayer(joined);
  expect(layer.flows).toEqual({
    "UniqueId:fixture%3a4": {
      value: 250,
      by: "human",
      ref: "work:fans/flows/UniqueId:fixture%3a4",
    },
  });
  expect(layer.terminalDrops).toEqual({
    "UniqueId:fixture%3a4": {
      value: 0.27,
      by: "human",
      ref: "work:fans/terminalDrops/UniqueId:fixture%3a4",
    },
  });
});

// U4 supplies a real fans Work; this test owns only ducts edits.
const design = (raw: unknown) => ductsDesign(ductsDocumentSchema.parse(raw), neutralFansWork);

/**
 * Fitting pricing from the sheet (ducts LEDGER 2026-10-29): a person's table, rule assignment and
 * per-path proposed-fitting drop land on Work's own keys (`rules`, `ruleAssignments`, an
 * `assumptions` override), Work accepts them, and the resolver's layer reads them back.
 */
test("fitting edits land on Work's own keys and read back through the Work layer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ducts-fitting-edits-"));
  try {
    const registrations = [{ spec: ductSystems.work }];
    const workspace = new RouteWorkspace({
      store: fileRouteDocumentStore(stateFixture(dir)),
      registrations,
    });
    const scope = bindWork(
      "duct-systems",
      fixtureDocumentKey(addressSchema.parse("C:\\models\\fittings.rvt")),
    );
    const key = "proposed:14106988:1|14122436:1>14106988";
    const edits: DuctsCalcEdits = {
      tables: { "elbow-1d-le10": { table: "CD3-21" } },
      assignments: { "Round Elbow": { rule: "elbow-15d-45-le10" } },
      fittingDrops: { [key]: { inWg: 0.04 } },
    };
    const patches = editPatches(edits);
    expect(patches).toEqual([
      { path: ["rules", "elbow-1d-le10", "edit"], value: { value: { table: "CD3-21" } } },
      {
        path: ["ruleAssignments", "Round Elbow", "edit"],
        value: { value: { rule: "elbow-15d-45-le10" } },
      },
      {
        path: ["assumptions", `component-drop:${key}`, "edit"],
        value: { value: { kind: "component-drop", inWg: 0.04 } },
      },
    ]);
    expect(
      await workspace.apply(scope, "duct-systems", { kind: "human", via: "local" }, patches, 0),
    ).toMatchObject({
      ok: true,
    });
    const saved = await workspace.readRaw(scope, "duct-systems");
    const layer = workLayer(design(saved!.doc));
    expect(layer.rules).toEqual({
      "elbow-1d-le10": {
        value: "CD3-21",
        by: "human",
        ref: "work:duct-systems/rules/elbow-1d-le10",
      },
    });
    expect(layer.ruleAssignments).toEqual({
      "Round Elbow": {
        value: "elbow-15d-45-le10",
        by: "human",
        ref: "work:duct-systems/ruleAssignments/Round Elbow",
      },
    });
    expect(layer.assumptions?.[`component-drop:${key}`]).toMatchObject({
      value: { kind: "component-drop", inWg: 0.04 },
      by: "human",
    });

    // `null` takes each back.
    const cleared = editPatches({
      assignments: { "Round Elbow": null },
      fittingDrops: { [key]: null },
    });
    expect(
      await workspace.apply(
        scope,
        "duct-systems",
        { kind: "human", via: "local" },
        cleared,
        saved!.revision,
      ),
    ).toMatchObject({
      ok: true,
    });
    const after = workLayer(design((await workspace.readRaw(scope, "duct-systems"))!.doc));
    expect(after.ruleAssignments).toEqual({});
    expect(after.assumptions?.[`component-drop:${key}`]).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a criteria edit writes and clears one side's own cell, leaving the other side's cell alone", () => {
  // supply 850: its own cell; return stays unstaged, so it keeps the firm's value and source.
  expect(editPatches({ criteria: { velocityLimitFpm: { supply: 850 } } })).toEqual([
    { path: ["velocitySupplyFpm", "edit"], value: { value: 850 } },
  ]);
  // Clearing a side removes only its pending edit; an unsided criterion is one cell.
  expect(
    editPatches({
      criteria: { velocityLimitFpm: { return: null }, healBoxIn: null, splitPolicy: "even" },
    }),
  ).toEqual([
    { path: ["velocityReturnFpm"] },
    { path: ["healBoxIn"] },
    { path: ["splitPolicy", "edit"], value: { value: "even" } },
  ]);
  // The engine reads the layer the cells make.
  expect(
    criteriaLayer({
      velocitySupplyFpm: { edit: { value: 850 } },
      velocityReturnFpm: {},
      healBoxIn: { edit: { value: 30 } },
    }),
  ).toEqual({ velocityLimitFpm: { supply: 850 }, healBoxIn: 30 });
});

test("a stated rated ESP reaches the resolver's Work layer with its caller and cited ref, and is never a write target", () => {
  const key = "UniqueId:fixture%3a4";
  const fans = fansDocumentSchema.parse({
    ratedEsp: { [key]: { edit: { value: { inWg: 0.75 }, by: "pea", ref: "submittal p3" } } },
  });
  expect(workLayer(ductsDesign(ductsDocumentSchema.parse({}), fans)).ratedEsp).toEqual({
    [key]: { value: 0.75, by: "pea", ref: "submittal p3" },
  });
  expect(
    fanWriteCells(fans, {
      nodes: [nodeOf(4, "equipment", { uniqueId: "fixture:4" })],
      segments: [],
    }),
  ).toEqual([]);
});

// P-040 falsifier: a stored cell the host could not read keeps its marker to the resolver. Its row is
// invalid at its Work location, never the model's own flow, and its readable neighbor is untouched.
test("a stored Work with one unreadable cell resolves that row invalid, never the model value, and its neighbor valid", () => {
  const [bad, good] = snapshot.nodes.filter((node) => node.kind === "terminal");
  const badKey = elementSubject(bad!),
    goodKey = elementSubject(good!);
  const fans = fansDocumentSchema.parse({
    flows: {
      [badKey]: { invalid: "expected number, received object" },
      [goodKey]: { edit: { value: 250, by: "human" } },
    },
  });
  const read = (work: WorkLayer) => resolveInputs({ snapshot, firm: TEST_FIRM, work }).terminals;
  const resolved = read(workLayer(ductsDesign(ductsDocumentSchema.parse({}), fans)));
  expect(resolved[String(bad!.id)]!.cfm).toMatchObject({
    status: "invalid",
    value: null,
    source: "Work",
    author: null,
    ref: `work:fans/flows/${badKey}`,
  });
  expect(resolved[String(good!.id)]!.cfm).toMatchObject({
    status: "valid",
    value: 250,
    source: "Work",
    author: "human",
  });
  // Without the marker the same row falls to a lower layer: the marker is what blocks it.
  expect(read({})[String(bad!.id)]!.cfm.status).not.toBe("invalid");
});
