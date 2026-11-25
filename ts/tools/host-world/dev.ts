#!/usr/bin/env node
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const toolDir = dirname(fileURLToPath(import.meta.url));
const tsDir = resolve(toolDir, "../..");
const vpBin = resolve(tsDir, "node_modules/.bin", process.platform === "win32" ? "vp.cmd" : "vp");

const tlc = spawn(process.execPath, [resolve(toolDir, "start-stepper.ts"), "--port", "4781"], {
  stdio: "inherit",
  windowsHide: true,
});

const vite = spawn(vpBin, ["dev", "--config", resolve(toolDir, "vite.config.ts")], {
  cwd: tsDir,
  stdio: "inherit",
  shell: process.platform === "win32",
  windowsHide: true,
});

function shutdown() {
  tlc.kill();
  vite.kill();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
tlc.on("exit", (code) => {
  vite.kill();
  process.exit(code ?? 0);
});
vite.on("exit", (code) => {
  tlc.kill();
  process.exit(code ?? 0);
});
