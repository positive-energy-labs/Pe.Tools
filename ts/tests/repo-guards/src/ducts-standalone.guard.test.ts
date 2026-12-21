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

import type { LossHome } from "../../../products/ducts/contract/src/product.ts";
import type { fanWrites } from "../../../products/ducts/contract/src/work-cells.neutral.ts";
import type * as Duct from "../../../products/ducts/domain/src/types.ts";
import type { DuctWriteExpect } from "../../../products/ducts/domain/src/write-expect.ts";

// Keep both conditionals inline. Comparing named aliases misses additional optional keys.
type Same<A, B> =
  (<U>() => U extends A ? 1 : 2) extends <U>() => U extends B ? 1 : 2 ? true : false;
type Check<T extends true> = T;
type Apply = native.DuctsApply.Res.Response;
type Heal = native.DuctsHeal.Res.Response;
type Snapshot = native.DuctsSnapshotWalk.Res.Response;

interface DriftTop extends Duct.DuctSnapshot {
  driftTop?: boolean | null;
}
interface DriftConnector extends Duct.DuctConnector {
  driftField?: string | null;
}
type WithPorts<T, C> = { [K in keyof T]: K extends "connectors" ? C[] : T[K] };
interface WithConnector<C extends Duct.DuctConnector> extends Duct.DuctSnapshot {
  nodes: WithPorts<Duct.DuctNode, C>[];
  segments: WithPorts<Duct.DuctSegment, C>[];
}

export type DuctWireParity = [
  Check<Same<keyof typeof fanWrites, LossHome>>,
  Check<Same<Duct.DuctSnapshot, Snapshot>>,
  Check<Same<WithConnector<Duct.DuctConnector>, Snapshot>>,
  // @ts-expect-error An extra optional snapshot property must break wire parity.
  Check<Same<DriftTop, Snapshot>>,
  // @ts-expect-error The same rule applies inside node and segment connector arrays.
  Check<Same<WithConnector<DriftConnector>, Snapshot>>,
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

it("typechecks the package root without Node globals, agent barrel or generated dependencies", () => {
  const root = createRequire(resolve(domain, "package.json")).resolve("@pe/ducts-domain");
  const config = ts.getParsedCommandLineOfConfigFile(
    resolve(domain, "tsconfig.standalone.json"),
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (error) => {
        throw Error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
      },
    },
  );
  if (!config) throw Error("No standalone config");
  expect(config.errors).toEqual([]);
  expect(config.options.types).toEqual([]);
  expect(config.fileNames).toEqual([root.replaceAll("\\", "/")]);
  // Diagnostics must cover unresolved imports in declarations and side-effect imports too.
  expect(config.options.skipLibCheck).toBe(false);
  expect(config.options.noUncheckedSideEffectImports).toBe(true);
  const program = ts.createProgram([root], config.options);
  const diagnostics = ts.getPreEmitDiagnostics(program);
  expect(
    ts.formatDiagnostics(diagnostics, {
      getCanonicalFileName: (name) => name,
      getCurrentDirectory: () => ts.sys.getCurrentDirectory(),
      getNewLine: () => "\n",
    }),
  ).toBe("");
  const files = program.getSourceFiles().map((file) => file.fileName.replaceAll("\\", "/"));
  expect(files).toContain(root.replaceAll("\\", "/"));
  expect(files.some((file) => file.endsWith("/domain/src/capture.ts"))).toBe(true);
  expect(
    files.filter((file) =>
      /\/generated\/|\.generated\.|\/host-contracts\/src\/agent\/index\.ts$/.test(file),
    ),
  ).toEqual([]);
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
