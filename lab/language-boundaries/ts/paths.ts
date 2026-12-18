import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
export const LAB = fileURLToPath(new URL("..", import.meta.url));
export const ROOT = resolve(LAB, "../..");
export const FIXTURE = resolve(ROOT, "ts/products/ducts/domain/src/fans/calc/fixtures/chadds-fc4-extension.json");
export const PLENUM = resolve(ROOT, ".artifacts/lab-data/plenum-sa7.bin");
export const ENGINE_DLL = resolve(ROOT, ".artifacts/lab-bin/Lab.Engine/Release/net10.0/Lab.Engine.dll");
export const ENGINE = ["dotnet", ENGINE_DLL];
export const OUT = process.env.LAB_OUT ?? "/home/pe/.t3/worktrees/Pe.Tools/t3-1b528381-6d718786eaccefe3/.artifacts/runs/raze-lab-20261219/t3-language";
