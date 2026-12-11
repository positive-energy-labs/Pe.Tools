import { bindWork, workKey } from "@pe/host-contracts/agent";
import { feedDep } from "@pe/host-contracts/agent/feed";
import { resourceDeps } from "@pe/host-internal/builtin-read-handles";
import {
  declaredDep,
  documentMark,
  evaluate,
  leaf,
  leafDeps,
  read,
  settingsFile,
  workInput,
  type InputPort,
} from "@pe/host-internal/reads/evaluator";
import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { fixtureDocumentKey } from "../../../packages/host-contracts/tests/agent/document-fixture.ts";
import { shellTimelineInput } from "../src/reads/shell-timeline.ts";

const document = fixtureDocumentKey("C:/Models/Leaf.rvt");
const port = (answer: (name: string, args: unknown) => unknown): InputPort => ({
  evaluation: "e",
  origin: { kind: "live", capturing: false },
  revision: () => 0,
  take: async (name, args) => answer(name, args),
});

test("a leaf that declares neither dep(args) nor immutable is refused where it is made", () => {
  for (const missing of [undefined, false, null, "mutable", {}])
    expect(() => leaf("probe", z.null(), z.null(), missing as never)).toThrow(
      `Leaf 'probe' declares neither dep(args) nor "immutable"`,
    );
  expect(leaf("probe.ok", z.null(), z.null(), "immutable").dep).toBe("immutable");
});

test("a take by bare name reads the dep its leaf declared, and an undeclared name is refused", () => {
  expect(declaredDep(documentMark.name)).toBe(documentMark.dep);
  expect(() => declaredDep("never-declared")).toThrow("No leaf named 'never-declared'");
});

test("a read's Value carries the sorted unique deps of every leaf it took; immutable leaves add none", async () => {
  const sha = leaf("probe:sha", z.string(), z.string(), "immutable");
  const probe = read("probe.deps", {
    input: z.null(),
    output: z.unknown(),
    async run(ctx) {
      await ctx.read(documentMark, document);
      await ctx.read(documentMark, document);
      await ctx.read(sha, "a".repeat(64));
      await ctx.read(settingsFile, { owner: "fans", target: null });
      return ctx.read(workInput, {
        owner: "duct-systems",
        scope: bindWork("duct-systems", document),
      });
    },
  });
  const value = await evaluate(
    probe,
    null,
    port((name) =>
      name === documentMark.name
        ? { observedSince: 0, changedAt: null, generation: 0 }
        : name === settingsFile.name
          ? []
          : name === sha.name
            ? "a".repeat(64)
            : null,
    ),
  );
  expect(value.deps).toEqual(
    [
      feedDep.document(document),
      feedDep.settings("firm", "fans"),
      feedDep.settings("user", "fans"),
      feedDep.work(workKey(bindWork("duct-systems", document))),
    ].sort(),
  );
});

test("settings, timeline and resource leaves name the facts that move them", () => {
  expect(leafDeps(settingsFile.dep, { owner: "fans", target: document })).toEqual([
    "file:firm/Settings",
    "file:project/Settings/fans.json",
    "file:user/Settings/fans.json",
  ]);
  expect(leafDeps(shellTimelineInput.dep, { document })).toEqual(
    [feedDep.document(document), feedDep.receipts(document), feedDep.shell].sort(),
  );
  const work = bindWork("duct-systems", document);
  expect(resourceDeps({ kind: "machine" })).toEqual([feedDep.machine]);
  expect(resourceDeps({ kind: "inventory" })).toEqual([feedDep.inventory]);
  expect(resourceDeps({ kind: "shell" })).toEqual([feedDep.shell]);
  expect(resourceDeps({ kind: "receipts", target: document })).toEqual([
    feedDep.receipts(document),
  ]);
  // P08: a command on another target may consume this Work, so only a target filter narrows.
  expect(resourceDeps({ kind: "receipts", work })).toEqual([feedDep.shell]);
  expect(resourceDeps({ kind: "receipts" }), "an unscoped list moves with every receipt").toEqual([
    feedDep.shell,
  ]);
  // P05: the families capture this reading projects moves it too.
  expect(resourceDeps({ kind: "families-reading", work })).toEqual([
    feedDep.capture("families-reading", workKey(work)),
    feedDep.work(workKey(work)),
    feedDep.document(document),
  ]);
  expect(resourceDeps({ kind: "ops-catalog", document })).toEqual([
    feedDep.machine,
    feedDep.document(document),
  ]);
});

test("a cross-owner Work read names the owner's Work, not the scope's route", () => {
  // Mutant (P10d): drop `route: owner`; a Fans read of a Duct Systems scope then holds the wrong Work.
  const scope = bindWork("duct-systems", document);
  expect(leafDeps(workInput.dep, { owner: "fans", scope })).toEqual([
    feedDep.work(workKey(bindWork("fans", document))),
  ]);
});
