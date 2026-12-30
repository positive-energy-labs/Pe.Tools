import { hostContextTokenPath, productScratchPath } from "@pe/host-contracts/node/service-identity";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { relative, sep } from "node:path";
import { expect, test } from "vite-plus/test";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { createMockPluginServer, loadBundledPlugin } from "./plugin-harness.ts";

const uninstallKeeps = ["cache", "logs", "services", "state"];

test("a host with a gateway writes only folders an uninstall keeps", async () => {
  const model = (id: string, endpoint: string) => ({
    id,
    supported_endpoints: [endpoint],
    metadata: { provider: { requires_client_auth: false } },
  });
  const gateway = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        data: [model("claude-opus-5-5", "/v1/messages"), model("gpt-6.2-sol", "/v1/responses")],
      }),
    );
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const address = gateway.address();
  if (!address || typeof address === "string") throw Error("Expected a TCP gateway");

  const { rootPath, serviceName } = resolveDesktopHostConfig();
  const harness = createMockPluginServer(() => ({ kind: "absent" }));
  const mod = await loadBundledPlugin();
  await mod.default(harness.host);
  try {
    const { port, base } = await harness.listen();
    harness.fireListening(port);
    const tokenPath = hostContextTokenPath(rootPath, serviceName);
    await expect.poll(() => existsSync(tokenPath)).toBe(true);
    const saved = await fetch(`${base}/pe/aperture`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "x-pe-context": readFileSync(tokenPath, "utf8"),
      },
      body: JSON.stringify({ gateway: `http://127.0.0.1:${address.port}` }),
    });
    expect(saved.status, await saved.text()).toBe(200);

    const homes = Object.values(await harness.host.providerInstances.read()).map(
      (instance) => (instance as { config: { homePath: string } }).config.homePath,
    );
    expect(homes.map((home) => existsSync(home))).toEqual([true, true]);
    const outside = [
      ...readdirSync(rootPath),
      ...[...homes, productScratchPath(rootPath)].map(
        (path) => relative(rootPath, path).split(sep)[0]!,
      ),
    ].filter((name) => !uninstallKeeps.includes(name));
    expect(outside).toEqual([]);
  } finally {
    await harness.closeAll();
    gateway.close();
  }
});
