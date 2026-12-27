import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Refused, RhvacRunner } from "@pe/host-core";
import { Effect } from "effect";
import { createJiti } from "jiti";

const { values } = parseArgs({
  options: {
    path: { type: "string" },
    output: { type: "string" },
    view: { type: "string", default: "open" },
  },
});
const { path, output, view } = values;
if (!path || !output || (view !== "open" && view !== "assemblies"))
  throw Error("Use --path <file.r10> --output <file.json> [--view open|assemblies]");
process.env.PE_LANE ??= "dev";
const jiti = createJiti(import.meta.url);
const { rhvacRunnerOps } =
  await jiti.import<typeof import("@pe/rooms-host/rhvac")>("@pe/rooms-host/rhvac");
const { resolveDesktopHostConfig } = await jiti.import<typeof import("../src/desktop-config.ts")>(
  "../src/desktop-config.ts",
);
const { desktopRhvacRunnerLayer } = await jiti.import<
  typeof import("../src/local/contributions.ts")
>("../src/local/contributions.ts");
const views: Record<typeof view, Effect.Effect<unknown, Refused, RhvacRunner>> = {
  open: rhvacRunnerOps.open({ path: resolve(path) }),
  assemblies: rhvacRunnerOps.assemblies({ path: resolve(path) }),
};
const read = views[view].pipe(Effect.provide(desktopRhvacRunnerLayer(resolveDesktopHostConfig())));
// effect-edge: cli-main
await Effect.runPromise(
  Effect.match(read, {
    onSuccess: (value) => writeFileSync(output, JSON.stringify(value, null, 2)),
    onFailure: ({ message }) => {
      console.error(message);
      process.exitCode = 1;
    },
  }),
);
