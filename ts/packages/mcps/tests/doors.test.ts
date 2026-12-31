import { expect, test } from "vite-plus/test";
import { peaProductTools, peaIndex, PeaCliCommands, searchIndex } from "../src/index.ts";
import { readCard } from "../src/pea/search.ts";

test("the public tools use four names and reject ambiguous zoom and execution requests", () => {
  expect(Object.keys(peaProductTools)).toEqual(["find", "run", "look", "pe_feedback"]);
  expect(Object.keys(new PeaCliCommands().commands())).toEqual(["find", "run", "look", "cancel"]);
  const { find, run, look } = peaProductTools;
  for (const args of [
    {},
    { query: "open a model" },
    { card: "revit.sessions" },
    { source: "ts/apps/host/src/app.ts:1" },
    { revitDocs: { query: "FilteredElementCollector" } },
    { revitDocs: { url: "local:Autodesk.Revit.DB.Element" } },
  ])
    expect(find.inputSchema.safeParse(args).success, JSON.stringify(args)).toBe(true);
  for (const args of [{ key: "op:host.status" }, { card: "revit.sessions", query: "open" }])
    expect(find.inputSchema.safeParse(args).success).toBe(false);
  for (const args of [{}, { member: "cs:Foo", source: "return 1" }])
    expect(run.inputSchema.safeParse(args).success).toBe(false);
  for (const kind of ["image", "page", "window", "pdf", "revit-view", "spill"])
    expect(look.inputSchema.safeParse({ kind }).success).toBe(true);
  expect(
    look.inputSchema.safeParse({ kind: "revit-view", documentKey: "doc-1", viewId: 12 }).success,
  ).toBe(true);
  expect(
    look.inputSchema.safeParse({ kind: "revit-view", documentKey: "doc-1", pngBase64: "abc" })
      .success,
  ).toBe(false);
});
test("the map leads to every SDK card by role and indexed member", () => {
  const cards = Object.keys(peaIndex.cardText).filter((c) => c.startsWith("revit."));
  expect(cards).toHaveLength(6);
  for (const card of cards) {
    const symbol = peaIndex.symbols.find((s) => s.card === card)!;
    expect(peaIndex.mapText).toContain(card);
    expect(readCard(card)).toContain(symbol.signature);
    expect(readCard(symbol.id)).toEqual(readCard(card));
  }
  expect(readCard("pe-space")).toContain("Inlined DTOs");
  for (const key of ["family.build", "family.look", "family.loadTest"]) {
    const card = readCard(key);
    expect(card).toContain(`# Operation Card: ${key}`);
    expect(readCard(`op:${key}`)).toEqual(card);
    expect(searchIndex(key).builtins.map((r) => r.id)).toContain(`op:${key}`);
  }
  expect(readCard("family.build")).toContain('{ kind: "session", session }');
  expect(readCard("family.loadTest")).toContain("FamilyVerifyPoint? Extents");
  expect(readCard("family.loadTest")).toContain("string? Units = null");
  for (const skill of peaIndex.symbols.filter((s) => s.kind === "skill"))
    expect(readCard(skill.id)).toContain("name:");
});
test("a full bucket of Pods cannot displace the requested built-in", () => {
  const query = "list sessions";
  const pods = Array.from({ length: 30 }, (_, i) => ({
    id: "pod:" + i,
    name: query,
    summary: query,
  }));
  const { builtins, pods: matches } = searchIndex(query, pods);
  expect(builtins).toEqual(searchIndex(query).builtins);
  expect(builtins.map((r) => r.id)).toContain(
    "ts:@positive-energy/sdk-client#RevitAgentClient.listSessions",
  );
  expect(matches).toHaveLength(8);
  expect(matches.every((r) => r.id.startsWith("pod:"))).toBe(true);
});

test("find surfaces RunEnvelope save guards and @pe/ducts physics as top hits in 1 call", () => {
  for (const query of [
    "save model irreversible",
    "save model without permission irreversible",
    "allowIrreversible",
    "TransactionGroup",
  ]) {
    const hits = searchIndex(query).builtins;
    expect(hits[0]?.id, query).toBe("skill:general/write-revit-csharp-script");
  }
  const scriptSkill = readCard("skill:general/write-revit-csharp-script");
  for (const needle of [
    'mode: "read"',
    "allowIrreversible",
    "TransactionGroup",
    "DocumentSaving",
    "DocumentSavingAs",
    "DocumentSynchronizingWithCentral",
    "DocumentClosing",
    "IRREVERSIBLE_EVENT_BLOCKED",
    "dotnet/Pe.Revit/Operations/RunEnvelope.cs",
    "dotnet/Pe.Shared.HostContracts/Run/RunContracts.cs",
  ]) {
    expect(scriptSkill).toContain(needle);
  }

  for (const query of ["pressure drop 24x12 duct cfm", "pressure drop rectangular duct cfm"]) {
    const hits = searchIndex(query).builtins;
    expect(hits[0]?.card, query).toBe("ducts");
    expect(hits.slice(0, 3).map((h) => h.id)).toContain("ts:@pe/ducts#solve");
  }
  const ductsCard = readCard("ducts");
  expect(ductsCard).toContain("friction(");
  expect(ductsCard).toContain("rectSection(");
  expect(ductsCard).toContain("GALVANIZED_STEEL_ROUGHNESS");
  expect(ductsCard).toContain("interface Section { areaFt2: number; dhIn: number }");
});
