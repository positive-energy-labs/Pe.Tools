import { hostState } from "../src/host-ownership.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { expect, test, vi } from "vite-plus/test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { makeHttpLive } from "../src/app.ts";

import { hostOwnership } from "../src/host-ownership.ts";
import { stateRoot, stateTree } from "@pe/host-contracts/service-identity";
import { productPathNames } from "@pe/host-contracts/contracts";
import * as contentHomes from "@pe/host-contracts/product-paths";
import { testInputContext } from "./effect-test.ts";
import { bootHost } from "./real-server.ts";
import { Deferred } from "effect";
import type { ServiceHostHandle } from "@pe/host-contracts/pe-service-host";
import { peaAgentInstructions } from "@pe/mcps";

import { prepareAgentDirectory } from "../src/agent-directory.ts";

const instructions = () => join(hostState().agent, "AGENTS.md");

const composeHost = () =>
  makeHttpLive({
    inputs: testInputContext(),
    capabilities: { revit: false },
    port: 0,
    webRoot: null,
    routeRegistrations: () => [],
    lifecycle: {
      latch: Deferred.makeUnsafe<void>(),
      handle: Deferred.makeUnsafe<ServiceHostHandle>(),
    },
  });

test.each(["directory", "file"])("host start refuses a .git %s above the override home", (kind) => {
  const home = process.env.PE_TOOLS_PRODUCT_HOME!;
  expect(hostState().agent).toBe(join(home, ".local-state", "state", "Agent"));
  const marker = join(dirname(home), ".git");
  expect(existsSync(marker)).toBe(false);
  if (kind === "directory") mkdirSync(marker);
  else writeFileSync(marker, "gitdir: elsewhere");
  try {
    expect(composeHost).toThrow(/Agent directory.*git checkout ancestor.*PE_TOOLS_PRODUCT_HOME/);
  } finally {
    rmSync(marker, { recursive: true, force: true });
  }
});

test("dev override refuses a junction into a checkout", () => {
  const root = mkdtempSync(join(process.env.PE_TEST_HOME_ROOT!, "agent-junction-"));
  const checkout = join(root, "checkout");
  const target = join(checkout, "agent");
  const junction = stateTree(root).agent;
  mkdirSync(target, { recursive: true });
  mkdirSync(join(checkout, ".git"));
  mkdirSync(dirname(junction), { recursive: true });
  symlinkSync(target, junction, "junction");
  const priorRoot = hostOwnership.rootPath;
  Object.defineProperty(hostOwnership, "rootPath", { value: root, configurable: true });
  try {
    expect(prepareAgentDirectory).toThrow(/git checkout ancestor/);
  } finally {
    Object.defineProperty(hostOwnership, "rootPath", { value: priorRoot, configurable: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("host starts under a plain temporary override home and prepares the agent folder without bootstrap", async () => {
  rmSync(dirname(hostState().agent), { recursive: true, force: true });
  expect(existsSync(instructions())).toBe(false);
  const host = await bootHost();
  try {
    const response = await fetch(`${host.base}/host/status`, { headers: { connection: "close" } });
    expect(response.status).toBe(200);
    await response.arrayBuffer();
    expect(existsSync(hostState().agent)).toBe(true);
    expect(existsSync(instructions())).toBe(false);
  } finally {
    await host.close();
  }
}, 30_000);

test("host start removes the kernel copy an earlier host wrote", () => {
  mkdirSync(hostState().agent, { recursive: true });
  writeFileSync(instructions(), peaAgentInstructions);
  composeHost();
  expect(existsSync(instructions())).toBe(false);
});

test("host start keeps the person's own AGENTS.md", () => {
  mkdirSync(hostState().agent, { recursive: true });
  writeFileSync(instructions(), "# My agent notes");
  const past = new Date("2000-01-01T00:00:00Z");
  utimesSync(instructions(), past, past);
  const before = statSync(instructions());
  composeHost();
  expect(statSync(instructions()).mtimeMs).toBe(before.mtimeMs);
  expect(readFileSync(instructions(), "utf8")).toBe("# My agent notes");
});

test.each([undefined, "", "   "])(
  "dev host start with override %s accepts its checkout-owned default",
  (override) => {
    const checkout = mkdtempSync(join(process.env.PE_TEST_HOME_ROOT!, "dev-checkout-"));
    mkdirSync(join(checkout, ".git"));
    const agent = join(stateRoot("dev", checkout, override), "state", "Agent");
    const priorRoot = hostOwnership.rootPath;
    Object.defineProperty(hostOwnership, "rootPath", {
      value: stateRoot("dev", checkout, override),
      configurable: true,
    });
    const content = vi.spyOn(contentHomes, "homeDirs").mockReturnValue([join(checkout, "content")]);
    vi.stubEnv(productPathNames.productHomeVariable, override);
    try {
      expect(hostOwnership.lane).toBe("dev");
      expect(agent).toBe(join(checkout, ".artifacts", "pe-tools", "state", "Agent"));
      composeHost();
      expect(existsSync(agent)).toBe(true);
    } finally {
      Object.defineProperty(hostOwnership, "rootPath", { value: priorRoot, configurable: true });
      content.mockRestore();
      vi.unstubAllEnvs();
      rmSync(checkout, { recursive: true, force: true });
    }
  },
);
