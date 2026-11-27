import { afterEach, expect, test, vi } from "vite-plus/test";
import { HOST_CONTEXT_VARIABLE } from "@pe/host-contracts/contracts";
import { runPeaMain, getPeaCliCommandNames } from "../src/cli.ts";

const { browser, adopt } = vi.hoisted(() => ({ browser: vi.fn(async () => {}), adopt: vi.fn() }));
vi.mock("@pe/browser/cli", () => ({ runBrowserCli: browser }));
vi.mock("@pe/mcps", () => ({
  adoptTerminalContext: adopt,
  T3_THREAD_VARIABLE: "T3CODE_THREAD_ID",
  PeaCliCommands: class {
    commands() {
      return {};
    }
  },
  discoverHostBaseUrl: vi.fn(),
  resolveWorkspaceKey: vi.fn(),
  startPeaMcp: vi.fn(),
}));
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

test("browser delegates the untouched CLI tail before terminal context adoption", async () => {
  vi.stubEnv("T3CODE_THREAD_ID", undefined);
  const tail = [
    "session",
    "Runtime.evaluate",
    "--target",
    "target",
    "--params-file",
    "C:/a folder/input.json",
  ];
  const args = ["browser", ...tail];
  await runPeaMain(args);
  expect(browser).toHaveBeenCalledExactlyOnceWith(tail, "pea browser");
  expect(args).toEqual(["browser", ...tail]);
  expect(adopt).not.toHaveBeenCalled();
  expect(getPeaCliCommandNames()).toContain("browser");
});

test("T3 shell browser refuses an inherited operator context before delegation", async () => {
  vi.stubEnv("T3CODE_THREAD_ID", "thread");
  vi.stubEnv(HOST_CONTEXT_VARIABLE, "operator-context");
  await expect(runPeaMain(["browser", "guide"])).rejects.toThrow(
    "A T3 shell cannot start pea browser",
  );
  expect(browser).not.toHaveBeenCalled();
});
