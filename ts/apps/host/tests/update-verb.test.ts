import { expect, test, vi } from "vite-plus/test";

import { updateVerb } from "../src/update-route.ts";
import { peRevitLauncher } from "../src/pe-revit-launch.ts";
import { sdkBinary, sdkCommand } from "./sdk-replay.ts";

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
    binary: sdkBinary,
    command: sdkCommand,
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
