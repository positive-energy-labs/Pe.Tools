/** @vitest-environment jsdom */
import { personHasControl } from "@pe/agent-contracts/browser";
import { SessionRef } from "@pe/agent-contracts/pea-session";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test, vi } from "vite-plus/test";
import { BrowserHandoffControl } from "./browser-handoff";

async function checkHandoffAfterRestart(renews: boolean) {
  const thread = SessionRef.make("fixture-chat");
  const handoff = "10000000-0000-4000-8000-0000000000fe";
  vi.stubEnv("PE_LANE", "dev");
  const start = async (active: boolean, port = 0) => {
    const { Effect, Exit, Layer, Scope } = await import("effect");
    const { HttpRouter, HttpServerResponse } = await import("effect/http");
    const { NodeHttpServer } = await import("@effect/platform-node");
    const { chatBrowserRoutes } = await import("../../../host/src/chat-browser-route");
    const { ChatBrowser } = await import("../../../host/src/chat-browser");
    const { requestIdentityLayer } = await import("../../../host/src/request-identity");
    const { settle } = await import("../../../host/tests/effect-test");
    const server = createServer();
    const address = () => (server.address() as AddressInfo).port;
    const scope = Scope.makeUnsafe();
    const unused = () => {
      throw Error("Unexpected browser operation");
    };
    const reading = active
      ? ({
          state: personHasControl,
          request: { thread, handoff, state: personHasControl, reason: "sign-in" },
        } as const)
      : ({ state: "closed" } as const);
    const routes = Layer.merge(
      HttpRouter.add("GET", "/", HttpServerResponse.html("<title>Fixture</title>")),
      chatBrowserRoutes.pipe(
        Layer.provide(
          Layer.succeed(ChatBrowser, {
            handoffStatus: async () => reading,
            signOut: unused,
            closeThread: unused,
            shutdown: unused,
            human: unused,
            prepareHandback: unused,
            agent: unused,
          }),
        ),
      ),
    ).pipe(
      Layer.provide(
        requestIdentityLayer({
          port: address,
          frontendOrigin: Effect.succeed(undefined),
          share: {
            read: async () => {
              throw Error("Unexpected remote request");
            },
            observe: () => {},
          },
        }),
      ),
    );
    await settle(
      Layer.buildWithScope(
        HttpRouter.serve(routes).pipe(
          Layer.provide(NodeHttpServer.layer(() => server, { host: "127.0.0.1", port })),
        ),
        scope,
      ),
    );
    return {
      port: address(),
      close: async () => {
        server.closeAllConnections();
        await settle(Scope.close(scope, Exit.void));
      },
    };
  };
  let host: Awaited<ReturnType<typeof start>> | undefined;
  const actualFetch = fetch;
  try {
    host = await start(true);
    const port = host.port;
    const base = `http://127.0.0.1:${port}`;
    let cookie = "";
    const navigation = async () => {
      const response = await actualFetch(base, {
        headers: {
          accept: "text/html",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "iframe",
          "sec-fetch-site": "same-origin",
          cookie,
        },
      });
      const next = response.headers.get("set-cookie");
      expect(response.status).toBe(200);
      expect(next).toBeTruthy();
      cookie = next!.split(";", 1)[0];
      await response.body?.cancel();
    };
    await navigation();
    const polls: number[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set("cookie", cookie);
      headers.set("referer", base + "/");
      headers.set("sec-fetch-site", "same-origin");
      const response = await actualFetch(new URL(url, base), { ...init, headers });
      polls.push(response.status);
      return response;
    });
    render(<BrowserHandoffControl run={{ thread, turn: "original" }} />);
    await screen.findByRole("button", { name: "Hand back to Pea" });
    await host.close();
    host = undefined;
    // New route and admission modules own a fresh cookie map. Keep the original client's cookie.
    vi.resetModules();
    host = await start(false, port);
    const expectedPolls = [200];
    for (let attempt = 0; attempt < (renews ? 1 : 3); attempt++) {
      const frame = await waitFor(
        () => {
          const frame = document.querySelector("iframe");
          if (!frame) throw Error("Expected renewal frame");
          return frame;
        },
        { timeout: 7000 },
      );
      expectedPolls.push(403);
      expect(polls).toEqual(expectedPolls);
      expect(frame.getAttribute("sandbox")).toBe("allow-same-origin");
      if (renews) await navigation();
      frame.dispatchEvent(new Event("load"));
      expectedPolls.push(renews ? 200 : 403);
    }
    await screen.findByText(
      renews ? "Pea’s browser window has closed." : "Couldn't reach Pe.Tools — reopen this chat",
    );
    expect(screen.queryByText(/Sign in in the browser window/)).toBeNull();
    expect(screen.queryAllByRole("button")).toEqual([]);
    // The fourth failed poll would start after the next 4-second backoff.
    await new Promise((resolve) => setTimeout(resolve, renews ? 3100 : 4100));
    expect(polls).toEqual(expectedPolls);
    expect(document.querySelector("iframe")).toBeNull();
  } finally {
    cleanup();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await host?.close();
  }
}

test(
  "the handoff card renews its old host cookie and stops on closed over loopback",
  () => checkHandoffAfterRestart(true),
  60_000,
);

test(
  "the handoff card stops after three renewals keep returning 403 over loopback",
  () => checkHandoffAfterRestart(false),
  60_000,
);
