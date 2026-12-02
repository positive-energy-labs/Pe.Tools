import { expect, test, vi } from "vite-plus/test";
import { specificBrowserRoutes } from "../src/browser-routes-policy.ts";
import { openBrowserProxy } from "../src/chat-browser-proxy.ts";

test("public office routes are refused before dialing and the table follows network changes", async () => {
  let network = "office";
  let time = 0;
  let rows = ["0.0.0.0/0", "::/0", "8.8.8.0/24", "2606:4700::/32"];
  const read = vi.fn(async () => rows);
  const routes = specificBrowserRoutes(
    read,
    () => network,
    () => time,
  );
  expect((await routes()).check("8.8.8.8")).toBe(true);
  expect((await routes()).check("2606:4700::1", "ipv6")).toBe(true);
  expect((await routes()).check("9.9.9.9")).toBe(false);
  expect(read).toHaveBeenCalledTimes(1);

  const dial = vi.fn(() => {
    throw Error("Fixture forbids dialing");
  });
  const proxy = await openBrowserProxy(
    () => [],
    async () => [{ address: "8.8.8.8", family: 4 }],
    dial,
    routes,
  );
  const { request } = await import("node:http");
  try {
    const refused = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(
        proxy.origin,
        {
          path: "http://office.fixture/",
          headers: {
            "proxy-authorization":
              "Basic " + Buffer.from("pea:" + proxy.password).toString("base64"),
          },
        },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      );
      req.on("error", reject).end();
    });
    expect(refused).toBe(403);
    expect(proxy.refusal()).toContain("office network route");
    expect(dial).not.toHaveBeenCalled();
  } finally {
    proxy.close();
  }
  network = "vpn";
  rows = ["0.0.0.0/0", "9.9.9.0/24"];
  expect((await routes()).check("9.9.9.9")).toBe(true);
  expect(read).toHaveBeenCalledTimes(2);
  time = 3001;
  rows = [];
  await expect(routes()).rejects.toThrow("Windows routing table unavailable");
});
