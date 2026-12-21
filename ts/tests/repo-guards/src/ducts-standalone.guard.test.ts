import { execFileSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vite-plus/test";
import * as native from "@pe/host-contracts/generated";
import {
  DUCT_UNIT_KINDS,
  FAN_BLOCKER_KINDS,
} from "../../../products/ducts/contract/src/vocabulary.neutral.ts";

import type * as Duct from "../../../products/ducts/domain/src/types.ts";
import type { DuctWriteExpect } from "../../../products/ducts/domain/src/write-expect.ts";

// Structural identity also checks nested optional keys that bidirectional assignability can miss.
type Identity<T> = <U>() => U extends T ? 1 : 2;
type Same<A, B> =
  Identity<A> extends Identity<B> ? (Identity<B> extends Identity<A> ? true : false) : false;
type Check<T extends true> = T;
type Apply = native.DuctsApply.Res.Response;
type Heal = native.DuctsHeal.Res.Response;

export type DuctWireParity = [
  Check<Same<Duct.DuctSnapshot, native.DuctsSnapshotWalk.Res.Response>>,
  Check<Same<Duct.DuctIssueKind, native.DuctsSnapshotWalk.Res.DuctIssueKind>>,
  Check<Same<(typeof DUCT_UNIT_KINDS)[number], native.DuctUnitKind>>,
  Check<Same<(typeof FAN_BLOCKER_KINDS)[number], native.FanBlockerKind>>,
  Check<Same<DuctWriteExpect, native.DuctsApply.Req.DuctWriteExpect>>,
  Check<
    Same<
      Duct.DuctApplyResult,
      {
        previewOnly: Apply["previewOnly"];
        writes: Pick<Apply["writes"][number], "id" | "uniqueId" | "kind" | "outcome">[];
        counts: Apply["counts"];
      }
    >
  >,
  Check<Same<Duct.DuctHealResult, Pick<Heal, "counts">>>,
];

const domain = resolve(import.meta.dirname, "../../../products/ducts/domain");
const imports = globSync("src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}", { cwd: domain }).flatMap(
  (file) => {
    const source = readFileSync(resolve(domain, file), "utf8");
    // Include type imports and re-exports, even in tests and fixtures that never reach the bundle.
    return ts.preProcessFile(source, true, true).importedFiles.map(({ fileName }) => ({
      file,
      specifier: fileName,
    }));
  },
);

it("ducts domain never imports the agent barrel", () => {
  expect(imports.length).toBeGreaterThan(0);
  expect(
    imports.filter(
      ({ specifier }) =>
        specifier === "@pe/host-contracts/agent" ||
        /host-contracts\/src\/agent(\/index(\.ts)?)?$/.test(specifier),
    ),
  ).toEqual([]);
});

it("ducts domain never imports generated contracts", () => {
  expect(
    imports.filter(({ specifier }) =>
      /(^|\/)generated(\/|$)|\.generated\.|^@pe\/host-contracts\/(catalog|native-homes|native-commands)$/.test(
        specifier,
      ),
    ),
  ).toEqual([]);
});

it("ducts production code uses portable dependencies", () => {
  expect(
    imports.filter(
      ({ file, specifier }) =>
        !/(?:\.test|[.-]fixture)\.ts$/.test(file) &&
        (isBuiltin(specifier) ||
          /^(effect|@pe\/host-contracts\/(decoders|native-schemas))(\/|$)/.test(specifier)),
    ),
  ).toEqual([]);
});

it("typechecks the study entry without ambient Node globals", () => {
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  execFileSync(process.execPath, [tsc, "--project", resolve(domain, "tsconfig.standalone.json")]);
}, 30000);

it("shares the C# vocabulary in native order", () => {
  expect(DUCT_UNIT_KINDS).toEqual(native.DUCT_UNIT_KINDS);
  expect(FAN_BLOCKER_KINDS).toEqual(native.FAN_BLOCKER_KINDS);
});

it("loads the public study functions directly in plain Node", () => {
  const study = `import { toCapture, suggestRoster, rosterInputs, resolveInputs, buildCalc,
    isCompleteClaim, solve, materials, toGrids, FIRM_SEED, DUCTS_DEFAULT_CRITERIA }
    from "@pe/ducts-domain";`;
  execFileSync(process.execPath, ["--input-type=module", "--eval", study], { cwd: domain });
});

it("bundles the package root as one neutral ESM file without Host operations or externals", () => {
  const script = resolve(domain, "scripts/bundle-standalone.ts");
  expect(execFileSync(process.execPath, [script, "--check"], { encoding: "utf8" })).toMatch(
    /ducts-domain\.mjs: [1-9]\d* inputs, 0 external imports/,
  );
});
