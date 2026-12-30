import { basename } from "node:path";
import type { Reporter } from "vite-plus/test/node";
import { emitNeedsAndExit } from "../../../scripts/needs.ts";

function dispatch(screen: boolean) {
  const args = process.argv.slice(2);
  if (args[0] === "run") args.shift();
  emitNeedsAndExit(
    "revit",
    screen ? ["windows-desk:revit", "windows-desk:screen"] : ["windows-desk:revit"],
    [
      "pnpm",
      "--dir",
      "ts/tests/proofs",
      "exec",
      "vp",
      "test",
      "run",
      ...args.filter((word) => word !== "--run"),
    ],
  );
}

export default class Dispatch implements Reporter {
  onTestRunStart: NonNullable<Reporter["onTestRunStart"]> = (specs) => {
    if (specs.length === 1 && basename(specs[0]!.moduleId) === "houses.proof.ts") dispatch(false);
  };

  onTestRunEnd: NonNullable<Reporter["onTestRunEnd"]> = (modules, errors, reason) => {
    if (reason !== "passed" || errors.length) {
      for (const error of errors) console.error(error);
      for (const module of modules) {
        for (const error of module.errors()) console.error(error);
        for (const test of module.children.allTests())
          for (const error of test.result().errors ?? []) console.error(error);
      }
      throw Error("Proof discovery failed. No request was dispatched.");
    }
    const screens = modules.flatMap((module) =>
      [...module.children.allTests()].flatMap((test) => {
        const { screen } = test.meta() as { screen?: boolean };
        return screen === undefined ? [] : [screen];
      }),
    );
    if (!screens.length) throw Error("No Revit proof selected.");
    dispatch(screens.includes(true));
  };
}
