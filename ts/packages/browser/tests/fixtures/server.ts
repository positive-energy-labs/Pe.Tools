import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";

export async function fixtureServer() {
  const html = await readFile(new URL("./page.html", import.meta.url));
  const gesturesHtml = await readFile(new URL("./gestures.html", import.meta.url));
  const pressHtml = await readFile(new URL("./press.html", import.meta.url));
  const appIcon = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAMAAAADAAQMAAABoEv5EAAAABlBMVEUiiMwAAABSDrcfAAAAHElEQVR4nO3BMQEAAADCoPVPbQ0PoAAAAADg1wASwAAB0sGsvgAAAABJRU5ErkJggg==",
    "base64",
  );
  const requests: string[] = [];
  const sessionCookie = `pe_fixture_auth=${randomUUID()}`;
  const authRequests: {
    path: string;
    method: string;
    authenticated: boolean;
    fetchUser?: string;
  }[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? "");
    if (request.url === "/sign-in" && request.method === "POST") {
      authRequests.push({
        path: request.url,
        method: request.method,
        authenticated: false,
        fetchUser: request.headers["sec-fetch-user"] as string | undefined,
      });
      response.writeHead(303, {
        location: "/account",
        "set-cookie": `${sessionCookie}; HttpOnly; SameSite=Lax; Max-Age=3600; Path=/`,
      });
      response.end();
    } else if (request.url === "/account") {
      const authenticated = request.headers.cookie?.split("; ").includes(sessionCookie) ?? false;
      authRequests.push({ path: request.url, method: request.method ?? "GET", authenticated });
      response.writeHead(authenticated ? 200 : 401, { "content-type": "text/html" });
      response.end(
        authenticated ? "<h1>Signed in as fixture-operator</h1>" : "<h1>Sign-in required</h1>",
      );
    } else if (request.url === "/disconnect") {
      request.socket.destroy();
    } else if (request.url === "/download") {
      response.writeHead(200, {
        "content-type": "text/plain",
        "content-disposition": 'attachment; filename="fixture.txt"',
      });
      response.end("Pe native download\n");
    } else if (request.url === "/resource") {
      response.end("Resource loaded");
    } else if (request.url === "/frame") {
      response.setHeader("content-type", "text/html");
      response.end(
        "<button id=\"frame-button\" onclick=\"this.textContent=event.isTrusted?'Frame trusted':'Frame untrusted'\">Frame action</button>",
      );
    } else if (request.url === "/app.webmanifest") {
      response.setHeader("content-type", "application/manifest+json");
      response.end(
        JSON.stringify({
          id: "/pe-fixture-app",
          name: "Pe browser app fixture",
          start_url: "/app",
          scope: "/",
          display: "standalone",
          display_override: ["window-controls-overlay"],
          icons: [{ src: "/app-icon.png", sizes: "192x192", type: "image/png" }],
        }),
      );
    } else if (request.url === "/app-icon.png") {
      response.setHeader("content-type", "image/png");
      response.end(appIcon);
    } else if (request.url === "/app") {
      response.setHeader("content-type", "text/html");
      response.end(
        '<link rel="manifest" href="/app.webmanifest"><h1>App fixture</h1>' +
          "<button onclick=\"if (event.isTrusted) this.textContent='Pressed'\">Press</button>",
      );
    } else if (request.url === "/gestures") {
      response.setHeader("content-type", "text/html");
      response.end(gesturesHtml);
    } else if (request.url === "/press") {
      response.setHeader("content-type", "text/html");
      response.end(pressHtml);
    } else if (request.url === "/press-frame") {
      response.setHeader("content-type", "text/html");
      response.end(
        '<body style="margin:0"><button style="width:100%;height:60px" onclick="parent.document.getElementById(\'log\').textContent+=\'frame;\'">In frame</button>',
      );
    } else if (request.url === "/press-frame-asks") {
      response.setHeader("content-type", "text/html");
      response.end(
        "<body style='margin:0'><button style='width:100%;height:60px' onpointerdown='setTimeout(confirm)'>Ask</button>",
      );
    } else if (request.url === "/popup") {
      response.setHeader("content-type", "text/html");
      response.end("<h1>Native popup</h1>");
    } else {
      response.setHeader("content-type", "text/html");
      response.end(html);
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture did not bind");
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    authRequests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
