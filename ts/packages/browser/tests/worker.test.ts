import { afterEach, expect, test, vi } from "vite-plus/test";
import { fileURLToPath } from "node:url";
import { browserWorkerCommand, dispatchBrowserWorker } from "../src/worker.ts";

const { keeper, guardian } = vi.hoisted(() => ({
  keeper: vi.fn(async () => {}),
  guardian: vi.fn(async () => {}),
}));
vi.mock("../src/keeper.ts", () => ({ runBrowserKeeper: keeper }));
vi.mock("../src/attached-guardian.ts", () => ({ runAttachedGuardian: guardian }));

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

test("source launches round-trip both worker modes through the sibling Node entry", async () => {
  for (const mode of ["keeper", "attached-guardian"] as const) {
    const launch = browserWorkerCommand(mode, "C:/product home/browser/config.json");
    expect(launch.command).toBe(process.execPath);
    expect(launch.args[0]).toBe(fileURLToPath(new URL("../src/worker-entry.ts", import.meta.url)));
    expect(await dispatchBrowserWorker(launch.args.slice(1))).toBe(true);
  }
  expect(keeper).toHaveBeenCalledExactlyOnceWith("C:/product home/browser/config.json");
  expect(guardian).toHaveBeenCalledExactlyOnceWith("C:/product home/browser/config.json");
});

test("malformed worker invocations refuse before execution", async () => {
  expect(await dispatchBrowserWorker(["browser", "guide"])).toBe(false);
  const launch = browserWorkerCommand("keeper", "config.json");
  const workerArgs = launch.args.slice(1);
  for (const args of [
    workerArgs.slice(0, 2),
    [...workerArgs, "extra"],
    [workerArgs[0]!, "eval", "x"],
  ])
    await expect(dispatchBrowserWorker(args)).rejects.toMatchObject({ code: "InvalidOptions" });
  expect(keeper).not.toHaveBeenCalled();
  expect(guardian).not.toHaveBeenCalled();
});
