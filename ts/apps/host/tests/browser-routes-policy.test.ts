import { expect, test, vi } from "vite-plus/test";
import { createServer, request } from "node:http";
import { connect, createServer as createTcpServer, type AddressInfo } from "node:net";
import { once } from "node:events";
import { reveal } from "@pe/host-contracts/credential-read";
import { parseWindowsRoutes, specificBrowserRoutes } from "../src/browser-routes-policy.ts";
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
  expect(await routes(({ routes }) => routes.check("8.8.8.8"))).toBe(true);
  expect(await routes(({ routes }) => routes.check("2606:4700::1", "ipv6"))).toBe(true);
  expect(await routes(({ routes }) => routes.check("9.9.9.9"))).toBe(false);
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
  try {
    const refused = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(
        proxy.origin,
        {
          path: "http://office.fixture/",
          headers: {
            "proxy-authorization":
              "Basic " + Buffer.from("pea:" + reveal(proxy.password)).toString("base64"),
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
  expect(await routes(({ routes }) => routes.check("9.9.9.9"))).toBe(true);
  expect(read).toHaveBeenCalledTimes(2);
  time = 3001;
  rows = [];
  expect(await routes(({ generation }) => generation)).toBe(2);
  await vi.waitFor(async () => {
    await expect(routes(({ generation }) => generation)).rejects.toThrow(
      "Windows routing table unavailable",
    );
  });
  expect(read).toHaveBeenCalledTimes(3);
});

test("a new interface generation blocks and supersedes an older pending decision", async () => {
  let network = "office";
  let time = 0;
  const old = Promise.withResolvers<string[]>();
  const newer = Promise.withResolvers<string[]>();
  const routes = specificBrowserRoutes(
    vi
      .fn<() => Promise<string[]>>()
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(newer.promise),
    () => network,
    () => time,
  );
  const dial = vi.fn();
  const decide = ({
    routes: table,
    generation,
  }: {
    routes: import("node:net").BlockList;
    generation: number;
  }) => {
    if (!table.check("8.8.8.8")) dial(generation);
    return generation;
  };
  const first = routes(decide);
  network = "vpn";
  const second = routes(decide);
  await Promise.resolve();
  expect(dial).not.toHaveBeenCalled();
  newer.resolve(["0.0.0.0/0", "8.8.8.8/32"]);
  expect(await second).toBe(2);
  expect(await first).toBe(2);
  old.resolve(["0.0.0.0/0"]);
  expect(dial).not.toHaveBeenCalled();
  time = 10;
  expect(await routes(decide)).toBe(2);
});

test("a timed refresh keeps using the last completed generation until the new one settles", async () => {
  let time = 0;
  const refresh = Promise.withResolvers<string[]>();
  const read = vi
    .fn<() => Promise<string[]>>()
    .mockResolvedValueOnce(["0.0.0.0/0"])
    .mockReturnValueOnce(refresh.promise);
  const decide = specificBrowserRoutes(
    read,
    () => "same interface",
    () => time,
  );
  const generation = () => decide(({ generation }) => generation);
  expect(await generation()).toBe(1);
  time = 3000;
  expect(await generation()).toBe(1);
  expect(await generation()).toBe(1);
  expect(read).toHaveBeenCalledTimes(2);
  refresh.resolve(["0.0.0.0/0", "8.8.8.8/32"]);
  await vi.waitFor(async () => expect(await generation()).toBe(2));
});

test("parses both families without relying on localized headings or labels", () => {
  const header =
    "Publicar Tipo Métrica Prefijo Índice Puerta\n------- -------- --- ------------------------ --- ------------------------\n";
  expect(parseWindowsRoutes(header + "No  Manual  0  8.8.8.0/24  14  En vínculo", 4)).toEqual([
    "8.8.8.0/24",
  ]);
  expect(
    parseWindowsRoutes(
      header + "No  Manual  10  2606:4700:1234:1:2:3:abcd:1/128  42  En vínculo",
      6,
    ),
  ).toEqual(["2606:4700:1234:1:2:3:abcd:1/128"]);
  expect(() => parseWindowsRoutes(header + "No  Manual  0  invalid  14  En vínculo", 4)).toThrow();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(() =>
      parseWindowsRoutes(header + "No  Manual  0  8.8.8.0/24  14  On-link  extra", 4),
    ).toThrow("Invalid Windows route column count");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("7 columns"));
  } finally {
    warn.mockRestore();
  }
});

test("a changed snapshot cuts an established CONNECT tunnel and HTTP response without another request", async () => {
  let interfaceKey = "office";
  const echoFixture = createTcpServer((socket) => socket.pipe(socket));
  const httpFixture = createServer((_req, response) => response.write("response started"));
  echoFixture.listen(0, "127.0.0.1");
  httpFixture.listen(0, "127.0.0.1");
  await Promise.all([once(echoFixture, "listening"), once(httpFixture, "listening")]);
  const routes = specificBrowserRoutes(
    async () => (interfaceKey === "office" ? ["0.0.0.0/0"] : ["0.0.0.0/0", "8.8.8.8/32"]),
    () => interfaceKey,
  );
  const proxy = await openBrowserProxy(
    () => [],
    async () => [{ address: "8.8.8.8", family: 4 }],
    ({ port }) =>
      connect(
        ((port === 443 ? echoFixture : httpFixture).address() as AddressInfo).port,
        "127.0.0.1",
      ),
    routes,
  );
  const tunnel = connect(Number(new URL(proxy.origin).port), "127.0.0.1");
  const credential = "Basic " + Buffer.from("pea:" + reveal(proxy.password)).toString("base64");
  try {
    const tunnelClosed = once(tunnel, "close");
    tunnel.write(
      "CONNECT allowed.fixture:443 HTTP/1.1\r\nHost: allowed.fixture:443\r\n" +
        "Proxy-Authorization: " +
        credential +
        "\r\n\r\n",
    );
    const [response] = await once(tunnel, "data");
    expect(String(response)).toContain("200 Connection Established");
    tunnel.write("still connected");
    const [echo] = await once(tunnel, "data");
    expect(String(echo)).toBe("still connected");
    const responseStream = await new Promise<import("node:http").IncomingMessage>(
      (resolve, reject) => {
        request(
          proxy.origin,
          {
            path: "http://allowed.fixture/",
            headers: { "proxy-authorization": credential },
          },
          resolve,
        )
          .on("error", reject)
          .end();
      },
    );
    const responseClosed = new Promise<void>((resolve) => responseStream.once("close", resolve));
    responseStream.on("error", () => {});
    const [firstChunk] = await once(responseStream, "data");
    expect(String(firstChunk)).toBe("response started");
    interfaceKey = "vpn";
    await Promise.all([tunnelClosed, responseClosed]);
    expect(responseStream.complete).toBe(false);
  } finally {
    tunnel.destroy();
    proxy.close();
    echoFixture.close();
    httpFixture.close();
  }
});

test("forwarding uses the socket opened by the generation-tagged final route decision", async () => {
  const fixture = createServer((_req, res) => res.end("fixture"));
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const address = fixture.address();
  if (!address || typeof address === "string") throw Error("Expected local fixture address");
  const dial = vi.fn(() => connect(address.port, "127.0.0.1"));
  const routes = specificBrowserRoutes(
    async () => ["0.0.0.0/0"],
    () => "fixture",
  );
  const proxy = await openBrowserProxy(
    () => [],
    async () => [{ address: "8.8.8.8", family: 4 }],
    dial,
    routes,
  );
  try {
    const body = await new Promise<string>((resolve, reject) => {
      const req = request(
        proxy.origin,
        {
          path: "http://allowed.fixture/",
          headers: {
            "proxy-authorization":
              "Basic " + Buffer.from("pea:" + reveal(proxy.password)).toString("base64"),
          },
        },
        (response) => {
          let body = "";
          response.setEncoding("utf8").on("data", (chunk) => {
            body += chunk;
          });
          response.on("end", () => resolve(body)).on("error", reject);
        },
      );
      req.on("error", reject).end();
    });
    expect(body).toBe("fixture");
    expect(dial).toHaveBeenCalledExactlyOnceWith({
      host: "8.8.8.8",
      family: 4,
      port: 80,
      generation: 1,
    });
  } finally {
    proxy.close();
    fixture.close();
  }
});
