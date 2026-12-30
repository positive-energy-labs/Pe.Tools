import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vite-plus/test";
import { browserHome } from "../src/discover.ts";

const PEA = fileURLToPath(new URL("../../../apps/pea/src/main.ts", import.meta.url));
const password = randomBytes(18).toString("base64url");
const visit = `visit=${randomBytes(18).toString("base64url")}`;
const cutSheet = randomBytes(4096);
const form = `<!doctype html><title>Vendor portal</title><p>Not signed in.</p>
  <form method="post" action="/signin"><label>Email <input name="user"></label>
  <label>Password <input name="password" type="password"></label>
  <label>Short code <input name="code" type="password" maxlength="4"></label><button>Sign in</button></form>`;

const requests: { path: string; signedIn: boolean; headless: boolean; passwordRight?: boolean }[] =
  [];
const site = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += String(chunk);
  const path = request.url!;
  if (path === "/favicon.ico") return void response.writeHead(404).end();
  const signedIn = request.headers.cookie?.split("; ").includes(visit) ?? false;
  const seen = { path, signedIn, headless: /Headless/.test(request.headers["user-agent"] ?? "") };
  if (request.method === "POST") {
    const passwordRight = new URLSearchParams(body).get("password") === password;
    requests.push({ ...seen, passwordRight });
    const cookie = { "set-cookie": `${visit}; Max-Age=86400; Path=/; HttpOnly` };
    return void response.writeHead(303, { location: "/", ...(passwordRight ? cookie : {}) }).end();
  }
  requests.push(seen);
  if (path !== "/cut-sheet.pdf")
    response
      .setHeader("content-type", "text/html")
      .end(signedIn ? "<!doctype html><title>Vendor portal</title>Signed in as designer." : form);
  else if (signedIn) response.setHeader("content-type", "application/pdf").end(cutSheet);
  else response.writeHead(401, { "content-type": "text/html" }).end("Sign in first.");
});

const said: string[] = [];
async function pea(exit: number, ...args: string[]) {
  const { code, out, err } = await new Promise<{ code: unknown; out: string; err: string }>(
    (done) =>
      execFile(process.execPath, [PEA, "browser", ...args], (error, out, err) =>
        done({ code: error ? error.code : 0, out, err }),
      ),
  );
  said.push(out, err);
  expect(code, `${args.join(" ")}\n${out}${err}`).toBe(exit);
  return JSON.parse(out || err);
}

async function filesHolding(root: string, text: string) {
  const files = (await readdir(root, { recursive: true, withFileTypes: true })).filter((entry) =>
    entry.isFile(),
  );
  const forms = [Buffer.from(text), Buffer.from(text, "utf16le")];
  const found: string[] = [];
  for (const { parentPath, name } of files) {
    const bytes = await readFile(join(parentPath, name));
    if (forms.some((form) => bytes.includes(form))) found.push(join(parentPath, name));
  }
  return found;
}

let root = "";
afterEach(async () => {
  for (const { id } of await pea(0, "list")) await pea(0, "stop", id);
  site.closeAllConnections();
  site.close();
  await rm(root, { recursive: true, force: true });
});

test("pea browser stays signed in after its saved window is closed and opened again, and never shows or saves the password", async () => {
  root = await mkdtemp(join(tmpdir(), "pe-saved-sign-in-"));
  const secret = join(root, "password.txt");
  const downloads = join(root, "downloads");
  await mkdir(downloads);
  await writeFile(secret, password);
  await once(site.listen(0, "127.0.0.1"), "listening");
  const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
  const sheet = `${origin}cut-sheet.pdf`;
  const save = (session: string, target: string, url: string) => [
    session,
    "download",
    ...["--target", target, "--url", url, "--dir", downloads],
  ];

  const { id: throwaway } = await pea(0, "launch");
  const { target: stranger } = await pea(0, throwaway, "open", origin);
  expect((await pea(0, throwaway, "text", "--target", stranger)).text).toContain("Not signed in");
  expect(await pea(1, ...save(throwaway, stranger, sheet))).toMatchObject({
    error: "NotAFile",
    message: expect.stringMatching(/answered 401.*not signed in.*the saved one/),
  });
  expect(await readdir(downloads)).toEqual([]);
  expect(requests.at(-1)).toEqual({ path: "/cut-sheet.pdf", signedIn: false, headless: true });
  await pea(0, "stop", throwaway);

  const first = await pea(0, "launch", "--visible", "--persistent");
  const { target } = await pea(0, first.id, "open", origin);
  const type = (exit: number, name: string, ...text: string[]) =>
    pea(exit, first.id, "type", "--target", target, "--name", name, ...text, "--replace");
  await type(0, "Email", "--text", "designer");
  expect(await type(2, "Short code", "--text-file", secret)).toMatchObject({
    outcome: "mismatch",
    typed: password.length,
    has: 4,
    next: expect.any(String),
  });
  await type(0, "Password", "--text-file", secret);
  await pea(0, first.id, "press", "--target", target, "--key", "Enter");
  await expect
    .poll(async () => (await pea(0, first.id, "text", "--target", target)).text)
    .toContain("Signed in as designer");
  expect(requests.filter(({ path }) => path === "/signin")).toEqual([
    { path: "/signin", signedIn: false, headless: false, passwordRight: true },
  ]);
  await pea(0, "stop", first.id);
  expect((await pea(1, "targets", first.id)).message).toMatch(/Run list .*launch again/);

  const before = requests.length;
  const { id: again } = await pea(0, "launch", "--visible", "--persistent");
  expect(again).not.toBe(first.id);
  const { target: tab } = await pea(0, again, "open", origin);
  expect((await pea(0, again, "text", "--target", tab)).text).toContain("Signed in as designer");
  const downloaded = await pea(0, ...save(again, tab, sheet));
  expect(cutSheet.equals(await readFile(downloaded.path))).toBe(true);
  const { target: viewer } = await pea(0, again, "open", sheet);
  const fromViewer = await pea(0, ...save(again, viewer, `${sheet}#page=1`));
  expect(fromViewer.path).not.toBe(downloaded.path);
  expect(cutSheet.equals(await readFile(fromViewer.path))).toBe(true);
  const after = requests.slice(before);
  expect(new Set(after.map(({ path }) => path))).toEqual(new Set(["/", "/cut-sheet.pdf"]));
  expect(after.filter(({ signedIn, headless }) => !signedIn || headless)).toEqual([]);
  await pea(0, "stop", again);

  await rm(secret);
  expect(existsSync(first.profile)).toBe(true);
  expect(await filesHolding(browserHome(), origin)).not.toEqual([]);
  expect(await filesHolding(browserHome(), password)).toEqual([]);
  expect(await filesHolding(root, password)).toEqual([]);
  expect(said.join("\n")).toContain("designer");
  expect(said.join("\n")).not.toContain(password);
});
