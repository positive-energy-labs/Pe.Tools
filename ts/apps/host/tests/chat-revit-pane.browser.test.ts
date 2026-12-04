import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { attachBrowser, gestures, openBrowser } from "@pe/browser";
import { browserCommand } from "@pe/agent-contracts/browser";
import { documentKeySchema } from "@pe/agent-contracts";
import { HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/service-identity";
import { expect, test } from "vite-plus/test";
import { openRevitPane } from "../src/chat-revit-pane.ts";
import { hostOwnership } from "../src/host-ownership.ts";
import { sessionView } from "./effect-test.ts";

test("the registered pane alone receives a trusted click on the bound sandboxed Page", async () => {
  const key = documentKeySchema.parse("fixture-project");
  const sdkSession = { session: "fixture-revit", processIncarnation: { pid: 932, startedAt: 55 } };
  const selector = { sdkSession, documentKey: key };
  expect(browserCommand.safeParse({ kind: "open", input: { revitPane: selector } }).success).toBe(
    true,
  );
  expect(
    browserCommand.safeParse({
      kind: "open",
      input: { revitPane: selector, endpoint: "http://127.0.0.1:9222" },
    }).success,
  ).toBe(false);

  let clicked = 0;
  let openId = "original";
  let surface = "revit-pane";
  const originalRegistration = "c42c4e1d-1655-4425-b816-0ead6b133154";
  let registrationId: string | undefined = originalRegistration;
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://fixture");
    if (url.pathname === "/pe/native-view") {
      if (request.headers[HOST_RUNTIME_SERVICE_HEADER] !== hostOwnership.serviceName) {
        response.writeHead(403).end();
        return;
      }
      if (!registrationId) {
        response.writeHead(404).end();
        return;
      }
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ registrationId, surface, session: "pe-app" }));
    } else if (url.pathname === "/clicked") {
      clicked++;
      response.writeHead(204).end();
    } else if (url.pathname === "/pages/witness/") {
      response.writeHead(200, { "content-type": "text/html" }).end(`
        <button>Write witness</button>
        <script>document.querySelector("button").onclick = (event) => {
          if (event.isTrusted) navigator.sendBeacon("/clicked");
        };</script>
      `);
    } else {
      const target = url.pathname === "/wrong-model" ? "other-model" : key;
      response.writeHead(200, { "content-type": "text/html" }).end(`
        <style>iframe { position: absolute; inset: 90px auto auto 120px; width: 500px; height: 300px; }</style>
        <iframe sandbox="allow-scripts" src="/pages/witness/?target=${target}"></iframe>
      `);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const browser = await openBrowser({ mode: "headless" });
  const open = (allowed = origin) =>
    openRevitPane(
      selector,
      [allowed],
      hostOwnership.rootPath,
      async () => [
        sessionView({
          ...hostOwnership,
          runtimeMatch: "verified",
          connected: true,
          sessionId: "pe-app",
          sdkSessionId: sdkSession.session,
          processId: sdkSession.processIncarnation.pid,
          processStartUtcUnixMs: sdkSession.processIncarnation.startedAt,
          state: { openDocuments: [{ key, openId, isActive: true, window: "windowed" }] },
        }),
      ],
      async () => [],
      () => {},
      () => attachBrowser({ endpoint: browser.info.endpoint, privateControl: true }),
    );
  const show = async (path: string) => {
    const page = await browser.page({ url: origin + path });
    await expect.poll(() => page.evaluate(() => document.readyState)).toBe("complete");
    await page.release();
    return page.targetId;
  };
  try {
    await show("/wrong-model");
    await expect(open()).rejects.toThrow("bound Page");
    await expect(open("http://127.0.0.1:1")).rejects.toThrow("bound Page");
    const targetId = await show("/pane");
    surface = "revit-strip";
    await expect(open()).rejects.toThrow("bound Page");
    surface = "revit-pane";

    const pane = await open();
    try {
      expect(pane.page.targetId).toBe(targetId);
      const { evaluate } = await pane.read();
      expect(await evaluate(() => document.querySelector("button")?.textContent ?? null)).toBe(
        "Write witness",
      );
      const click = gestures({ send: pane.page.send, evaluate }, { pointer: pane.pointer }).click;
      expect(await click({ role: "button", name: "Write witness" })).toMatchObject({
        outcome: "done",
      });
      await expect.poll(() => clicked).toBe(1);
      let pointerReads = 0;
      const retiredClick = gestures(
        { send: pane.page.send, evaluate },
        {
          pointer: (point) => {
            if (++pointerReads === 2) registrationId = undefined;
            return pane.pointer(point);
          },
        },
      ).click;
      await expect(retiredClick({ role: "button", name: "Write witness" })).rejects.toThrow(
        "opening changed",
      );
      expect(clicked).toBe(1);
      registrationId = "546f08ce-a37f-412b-809c-a6bcdab8454d";
      await expect(click({ role: "button", name: "Write witness" })).rejects.toThrow(
        "opening changed",
      );
      registrationId = originalRegistration;
      openId = "reopened";
      await expect(click({ role: "button", name: "Write witness" })).rejects.toThrow(
        "opening changed",
      );
      expect(clicked).toBe(1);
    } finally {
      await pane.close();
    }
    expect((await browser.targets()).map((target) => target.id)).toContain(targetId);
  } finally {
    try {
      await browser.close();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
}, 60_000);
