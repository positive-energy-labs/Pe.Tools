import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const hostDir = resolve(import.meta.dirname, "..");
const catalogScript = resolve(hostDir, "../../packages/host-contracts/scripts/ops-catalog-hash.ts");
const vpBin = resolve(hostDir, "../../node_modules/vite-plus/bin/vp");

for (const [cmd, args, env] of [
  [process.execPath, [catalogScript], process.env],
  [process.execPath, [vpBin, "pack"], { ...process.env, PE_BUILD_PLUGIN: "1" }],
] as const) {
  const result = spawnSync(cmd, args, { cwd: hostDir, stdio: "inherit", env });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
