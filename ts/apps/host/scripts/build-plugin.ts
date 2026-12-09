import { spawnSync } from "node:child_process";

// Only the installer payload needs the Windows-native files staged by the pack hooks.
const result = spawnSync(process.execPath, ["--run", "build"], {
  cwd: new URL("..", import.meta.url),
  stdio: "inherit",
  env: { ...process.env, PE_STAGE_HOST_PAYLOAD: "1" },
  windowsHide: true,
});
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
