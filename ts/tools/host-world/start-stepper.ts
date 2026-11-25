#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { locateToolchain } from "@pe/tla-toolchain/toolchain.ts";

const toolDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(toolDir, "../../..");
const buildDir =
  process.env.HOST_WORLD_TLC_BUILD_DIR ?? join(repoRoot, ".artifacts", "host-world-tlc");
const javaSrc = join(toolDir, "TlcStepper.java");
const classFile = join(buildDir, "TlcStepper.class");

const { javaBin, javacBin, tlcJar } = await locateToolchain();
mkdirSync(buildDir, { recursive: true });

const needsCompile =
  !existsSync(classFile) || statSync(javaSrc).mtimeMs > statSync(classFile).mtimeMs;
if (needsCompile) {
  execFileSync(javacBin, ["-cp", tlcJar, "-d", buildDir, javaSrc], {
    stdio: "inherit",
    windowsHide: true,
  });
}

const cp = [buildDir, tlcJar].join(delimiter);
const extraArgs = process.argv.slice(2);
const sdkModelsDir = process.env.PE_SDK_MODELS_DIR;
if (sdkModelsDir && !extraArgs.includes("--sdk-models")) {
  extraArgs.push("--sdk-models", sdkModelsDir);
}
const child = spawn(
  javaBin,
  ["-XX:+UseParallelGC", "-cp", cp, "TlcStepper", "--repo", repoRoot, ...extraArgs],
  { stdio: "inherit", windowsHide: true },
);

child.on("exit", (code) => process.exit(code ?? 0));
