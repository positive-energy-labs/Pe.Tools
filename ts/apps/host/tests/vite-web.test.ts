import { testInputContext } from "./effect-test.ts";
import { ActionJournalService } from "../src/receipt-services.ts";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { get, type IncomingMessage } from "node:http";
import { Deferred, Effect, Layer } from "effect";
import { createServer as createViteServer } from "vite-plus";
import { expect, test } from "vite-plus/test";
import { makeHttpLive } from "../src/app.ts";
import { hostOwnership } from "../src/host-ownership.ts";
import type { ServiceHostHandle } from "@pe/host-contracts/pe-service-host";
import { readServiceFile } from "@pe/host-contracts/pe-service";
import { HOST_CONTEXT_HEADER } from "@pe/host-contracts/contracts";
import { hostContextTokenPath } from "@pe/host-contracts/service-identity";
import { checkoutIngress, devHostProxy } from "../../web/dev-proxy.ts";

function socketMessage(socket: WebSocket, predicate: (data: string) => boolean) {
  return new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("WebSocket message timed out"));
    }, 5_000);
    const message = (event: MessageEvent) => {
      if (predicate(String(event.data))) {
        cleanup();
        resolve(String(event.data));
      }
    };
    const cleanup = () => {
      clearTimeout(timeout);
      socket.removeEventListener("message", message);
    };
    socket.addEventListener("message", message);
  });
}

test("Vite owns HMR, proxies the claimed backend, and restarts without replacing it", async () => {
  const localAppData = mkdtempSync(join(tmpdir(), "pe-host-vite-"));
  const previousLocalAppData = process.env.LOCALAPPDATA;
  const previousProductHome = process.env.PE_TOOLS_PRODUCT_HOME;
  process.env.LOCALAPPDATA = localAppData;
  process.env.PE_TOOLS_PRODUCT_HOME = join(localAppData, "content");
  const webRoot = join(localAppData, "web");
  mkdirSync(webRoot);
  writeFileSync(
    join(webRoot, "index.html"),
    '<main>frontend</main><script type="module" src="/main.js"></script>',
  );
  writeFileSync(join(webRoot, "main.js"), 'import "/style.css";');
  writeFileSync(join(webRoot, "style.css"), "body { color: red; }");
  const webUrl = Deferred.makeUnsafe<string>();
  const latch = Deferred.makeUnsafe<void>();
  const handle = Deferred.makeUnsafe<ServiceHostHandle>();
  // effect-edge: island, phase 5
  const done = Effect.runPromise(
    Effect.scoped(
      Effect.raceFirst(
        Layer.launch(
          makeHttpLive({
            inputs: testInputContext(),
            capabilities: { revit: true },
            lifecycle: { handle, latch },
            port: 0,
            webRoot: null,
            webUrl,
          }).pipe(Layer.provide(ActionJournalService.live(null))),
        ),
        Deferred.await(latch),
      ),
    ),
  );
  const appBase = hostOwnership.rootPath;
  let vite: Awaited<ReturnType<typeof createViteServer>> | undefined;
  let socket: WebSocket | undefined;
  try {
    // effect-edge: island, phase 5
    const claimed = await Effect.runPromise(
      Deferred.await(handle).pipe(Effect.timeout("10 seconds")),
    );
    const backend = `http://127.0.0.1:${claimed.serviceFile.port}`;
    vite = await createViteServer({
      appType: "spa",
      configFile: false,
      root: webRoot,
      cacheDir: join(localAppData, "cache"),
      plugins: [checkoutIngress()],
      server: { host: "127.0.0.1", port: 0, proxy: devHostProxy(backend) },
    });
    await vite.listen();
    const browser = vite.resolvedUrls!.local[0]!.replace(/\/$/, "");
    // effect-edge: island, phase 5
    await Effect.runPromise(Deferred.succeed(webUrl, browser));
    expect(browser).not.toBe(backend);
    expect(await fetch(browser).then((r) => r.text())).toContain("frontend");
    const navigation = {
      headers: { accept: "text/html", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
    };
    const redirected = await fetch(`${backend}/pea?thread=kept`, {
      ...navigation,
      redirect: "manual",
    });
    expect(redirected.headers.get("location")).toBe(`${browser}/pea?thread=kept`);
    // Node fetch writes sec-fetch-mode=cors; use a raw request to model document navigation.
    const document = await new Promise<IncomingMessage>((resolve, reject) =>
      get(`${browser}/ops`, navigation, resolve).on("error", reject),
    );
    let html = "";
    for await (const chunk of document) html += chunk;
    expect(html).toContain("frontend");
    const cookie = document.headers["set-cookie"]?.[0]?.split(";")[0];
    expect(cookie).toContain(hostOwnership.serviceName);

    expect(await fetch(`${browser}/ops`).then((r) => r.json())).toHaveProperty("operations");
    expect(await fetch(`${browser}/host/status`).then((r) => r.json())).toEqual(
      await fetch(`${backend}/host/status`).then((r) => r.json()),
    );
    const terminal = readFileSync(hostContextTokenPath(appBase, hostOwnership.serviceName), "utf8");
    const settings = await fetch(`${browser}/pe/agent-settings`, {
      headers: { [HOST_CONTEXT_HEADER]: terminal },
    });
    expect([200, 503]).toContain(settings.status);
    expect(await settings.json()).toHaveProperty(settings.ok ? "spec" : "error");
    const world = encodeURIComponent(JSON.stringify([{ kind: "world" }]));
    const events = await fetch(`${browser}/pe/resources?keys=${world}`);
    const reader = events.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('"kind":"gap"');
    await reader.cancel();
    const bridge = new WebSocket(browser.replace("http:", "ws:") + "/api/bridge");
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        bridge.close();
        reject(new Error("Bridge proxy timed out"));
      }, 5_000);
      bridge.addEventListener("open", () => {
        clearTimeout(timer);
        bridge.close();
        resolve();
      });
      bridge.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("Bridge proxy failed"));
      });
    });
    await fetch(`${browser}/main.js`);
    await fetch(`${browser}/style.css`);
    const client = await fetch(`${browser}/@vite/client`).then((r) => r.text());
    const token = /const wsToken = "([^"]+)"/.exec(client)?.[1];
    socket = new WebSocket(
      browser.replace("http:", "ws:") + (token ? `/?token=${token}` : "/"),
      "vite-hmr",
    );
    await socketMessage(socket, (data) => data.includes('"connected"'));
    const update = socketMessage(socket, (data) => data.includes('"update"'));
    writeFileSync(join(webRoot, "style.css"), "body { color: blue; }");
    expect(await update).toContain("style.css");
    socket.close();
    await vite.restart();
    expect(await fetch(`${browser}/host/status`).then((r) => r.status)).toBe(200);
    expect((await readServiceFile(appBase, hostOwnership.serviceName))?.instanceId).toBe(
      claimed.serviceFile.instanceId,
    );
  } finally {
    socket?.close();
    await vite?.close();
    // effect-edge: island, phase 5
    await Effect.runPromise(Deferred.succeed(latch, undefined));
    await done;
    if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previousLocalAppData;
    if (previousProductHome === undefined) delete process.env.PE_TOOLS_PRODUCT_HOME;
    else process.env.PE_TOOLS_PRODUCT_HOME = previousProductHome;
    rmSync(localAppData, { force: true, recursive: true });
  }
}, 30_000);
