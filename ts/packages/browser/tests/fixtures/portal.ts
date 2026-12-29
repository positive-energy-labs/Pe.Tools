import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";

const page = (body: string) => `<!doctype html><title>Portal</title><body>${body}`;

export async function portalServer() {
  const server = createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url!, "http://portal.invalid");
    const wait = Number(searchParams.get("ms") ?? 0);
    if (pathname === "/file") {
      const name = searchParams.get("name")!;
      response.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-disposition": `attachment; filename="${name}"`,
        "content-length": name.length * 2,
      });
      response.write(name);
      setTimeout(() => response.end(name), wait);
      return;
    }
    if (pathname === "/sheet" || pathname === "/locked") {
      const locked = pathname === "/locked";
      response.writeHead(locked ? 401 : 200, {
        "content-type": locked ? "text/plain" : "application/pdf",
        ...(locked ? {} : { "content-disposition": 'inline; filename="sheet.pdf"' }),
      });
      response.end(locked ? "Sign in first." : "%PDF-1.4\n");
      return;
    }
    response.setHeader("content-type", "text/html");
    if (pathname === "/cookie") response.setHeader("set-cookie", "who=earlier; Max-Age=9999");
    const body = {
      "/late": "<button onclick=\"document.title='Pressed'\">Late button</button>",
      "/many": Array.from({ length: 451 }, (_, i) => `<button>Item ${i + 1}</button>`).join(""),
      "/framed": '<button>Outer</button><iframe title="Inside" src="/late"></iframe>',
      "/cookie": "cookie set",
      "/who": `cookie:[${request.headers.cookie ?? ""}]`,
    }[pathname];
    setTimeout(
      () =>
        response.end(
          page(
            body ??
              `<a id=same href="/file?name=same.pdf">same</a>
               <a id=slow href="/file?name=slow.pdf&ms=2500">slow</a>
               <a id=mine href="/file?name=my-own-report.pdf">mine</a>
               <a id=blank target=_blank rel=noopener href="/file?name=blank.pdf">blank</a>
               <button id=frame onclick="const f=document.createElement('iframe');f.hidden=true;f.src='/file?name=frame.pdf';document.body.append(f)">frame</button>`,
          ),
        ),
      wait,
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

export async function profileWithDownloads(root: string) {
  const profile = join(root, "daily");
  const downloads = join(root, "Downloads");
  await mkdir(join(profile, "Default"), { recursive: true });
  await mkdir(downloads);
  await writeFile(
    join(profile, "Default", "Preferences"),
    JSON.stringify({ download: { default_directory: downloads } }),
  );
  return { profile, downloads };
}
