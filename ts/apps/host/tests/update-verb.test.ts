import { expect, test, vi } from "vite-plus/test";

import { resolveUpdateSpawn, updateVerb } from "../src/update-route.ts";
import { peRevitLauncher } from "../src/pe-revit-launch.ts";
import { sdkFrame } from "./sdk-replay.ts";

vi.mock("../src/pe-revit-launch.ts", async (original) => ({
  ...(await original<typeof import("../src/pe-revit-launch.ts")>()),
  peRevitLauncher: vi.fn(() => ({ cmd: process.execPath, args: [] })),
}));

test("a missing shim rejects as a launch failure before spawning", async () => {
  vi.mocked(peRevitLauncher).mockImplementationOnce(() => {
    throw Error("missing shim");
  });
  await expect(updateVerb(["update", "apply"], true)).rejects.toThrow(
    "Tools could not start its installed updater.",
  );
});

test("the owned SDK child can exit without an acknowledgement", async () => {
  await expect(updateVerb(["-e", "process.exit(1)"], true)).rejects.toThrow();
});

test("a detached child exit reports the missing receipt before inherited stdout closes", async () => {
  const childScript = `
    require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(()=>{}, 3800)"], {
      stdio: "inherit", windowsHide: true,
    }).unref();
  `;
  const started = Date.now();
  await expect(updateVerb(["-e", childScript], true)).rejects.toThrow();
  expect(Date.now() - started).toBeLessThan(3000);
});

// A detached `update apply` prints its envelope at handoff and the installer stub keeps the stdout
// pipe open while it waits for this host to exit. The runner must resolve on the envelope, not on
// pipe close, or the host and the stub wait on each other (0.7.4 login update, 2026-10-09).
test("a detached run resolves on its envelope while the pipe stays open", async () => {
  const envelope = JSON.stringify({
    result: { state: "running", legs: [{ name: "handoff", status: "ok" }] },
    resolved: null,
    diagnostics: [],
    ...sdkFrame,
    nextSteps: [],
    guide: "",
    related: [],
    exitCode: 4,
  });
  // The mocked launcher selects an owned Node child; the verb is a script that
  // prints the envelope handed to it and then holds the pipe open like the stub does.
  const started = Date.now();
  const result = await Promise.race([
    updateVerb(
      ["-e", "process.stdout.write(process.argv.at(-1)); setTimeout(() => {}, 4000)", envelope],
      true,
    ),
    new Promise<"slow">((resolve) => setTimeout(() => resolve("slow"), 3000)),
  ]);
  expect(result).not.toBe("slow");
  expect(Date.now() - started).toBeLessThan(3000);
});

test("detached installed Windows update handoff routes through Pe.Host.exe --breakaway", () => {
  const launch = { cmd: "C:\\Pe\\shims\\pe-revit.exe", args: [] };
  const verbArgs = ["update", "apply", "plan-1"];
  const installedWin = {
    platform: "win32" as const,
    lane: "installed" as const,
    executablePath: "C:\\Pe\\bin\\host\\Pe.Host.exe",
  };
  expect(resolveUpdateSpawn(launch, verbArgs, true, installedWin)).toEqual({
    command: "C:\\Pe\\bin\\host\\Pe.Host.exe",
    args: ["--breakaway", "C:\\Pe\\shims\\pe-revit.exe", "update", "apply", "plan-1"],
    detached: false,
  });
  // Non-detached reads (update check, op result) stay inside the host job.
  expect(resolveUpdateSpawn(launch, ["update", "check"], false, installedWin)).toEqual({
    command: "C:\\Pe\\shims\\pe-revit.exe",
    args: ["update", "check"],
    detached: false,
  });
  // Dev / non-Windows launches run directly with detached passed through.
  expect(resolveUpdateSpawn(launch, verbArgs, true, { ...installedWin, lane: "dev" })).toEqual({
    command: "C:\\Pe\\shims\\pe-revit.exe",
    args: ["update", "apply", "plan-1"],
    detached: true,
  });
});
