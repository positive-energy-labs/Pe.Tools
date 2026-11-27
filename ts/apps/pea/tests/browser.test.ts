import { afterEach, expect, test, vi } from "vite-plus/test";
import { HOST_CONTEXT_VARIABLE } from "@pe/host-contracts/contracts";
import { runPeaMain, getPeaCliCommandNames } from "../src/cli.ts";

const { browser, adopt } = vi.hoisted(() => ({ browser: vi.fn(async () => {}), adopt: vi.fn() }));
vi.mock("@pe/browser/cli", () => ({ runBrowserCli: browser }));
vi.mock("@pe/mcps", () => ({
  adoptTerminalContext: adopt,
  PE_AGENT_SHELL_VARIABLE: "PE_AGENT_SHELL",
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

test("browser delegates the untouched CLI tail in an operator T3 Code thread", async () => {
  vi.stubEnv("T3CODE_THREAD_ID", "desktop-thread");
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

test("Pea agent shell browser refuses an inherited operator context before delegation", async () => {
  vi.stubEnv("PE_AGENT_SHELL", "t3");
  vi.stubEnv(HOST_CONTEXT_VARIABLE, "operator-context");
  await expect(runPeaMain(["browser", "guide"])).rejects.toThrow(
    "A T3 shell cannot start pea browser",
  );
  expect(browser).not.toHaveBeenCalled();
});
