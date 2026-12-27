import type { TestProject } from "vite-plus/test/node";
import { takeLane } from "../scripts/lane.ts";

const LIGHT_FILES = 4;
const LIGHT_WORKERS = 2;

export default async function testLane({ config, vitest }: TestProject) {
  const light = vitest.config.watch || vitest.state.getPaths().length <= LIGHT_FILES;
  if (!light) await takeLane(config.root.endsWith("repo-guards") ? "build" : "suite");
  const cap = Number(process.env.PE_LOCAL_MAX_WORKERS);
  if (cap > 0) config.maxWorkers ??= cap;
  else if (light && !process.env.GITHUB_ACTIONS) config.maxWorkers ??= LIGHT_WORKERS;
}
