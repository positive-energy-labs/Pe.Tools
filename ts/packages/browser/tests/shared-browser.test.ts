import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vite-plus/test";
import {
  attachBrowser,
  connectBrowser,
  gestures,
  listBrowsers,
  openBrowser,
  type BrowserSession,
} from "../src/index.ts";
import { portalServer, profileWithDownloads } from "./fixtures/portal.ts";

let portal: Awaited<ReturnType<typeof portalServer>>;
const roots: string[] = [];
const sessions: BrowserSession[] = [];

const tempRoot = async () => {
  const root = await mkdtemp(join(tmpdir(), "pe-shared-browser-"));
  roots.push(root);
  return root;
};
const track = (session: BrowserSession) => (sessions.push(session), session);

beforeAll(async () => {
  portal = await portalServer();
});
afterEach(async () => {
  for (const session of sessions.splice(0)) await session.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
afterAll(() => portal.close());

test("downloads from new tabs, hidden frames and two clients succeed while the person's own download is left alone", async () => {
  const root = await tempRoot();
  const { profile, downloads } = await profileWithDownloads(root);
  const daily = track(await openBrowser({ direct: true, home: join(root, "daily-home"), profile }));
  const home = join(root, "pea");
  const [first, second] = await Promise.all(
    [0, 1].map(async () =>
      track(await attachBrowser({ endpoint: daily.info.endpoint, home, direct: true })),
    ),
  );
  const person = await daily.page({ url: portal.url });
  const slowPage = await first!.page({ url: portal.url });
  const fastPage = await second!.page({ url: portal.url });
  const downloadDir = join(root, "pea-files");

  const slow = slowPage.download(() => gestures(slowPage).click("#slow"), {
    downloadDir,
    timeoutMs: 20_000,
  });
  await gestures(person).click("#mine");
  for (const name of ["same", "blank", "frame"]) {
    const result = await fastPage.download(() => gestures(fastPage).click(`#${name}`), {
      downloadDir,
      timeoutMs: 10_000,
    });
    expect(result).toMatchObject({
      filename: `${name}.pdf`,
      path: join(downloadDir, `${name}.pdf`),
    });
  }
  expect((await slow).filename).toBe("slow.pdf");
  expect((await readdir(downloadDir)).sort()).toEqual([
    "blank.pdf",
    "frame.pdf",
    "same.pdf",
    "slow.pdf",
  ]);
  expect(await readdir(downloads)).toEqual(["my-own-report.pdf"]);

  await expect(
    fastPage.download(() => gestures(fastPage).click("#slow"), { downloadDir, timeoutMs: 1_000 }),
  ).rejects.toMatchObject({
    code: "Timeout",
    message: expect.stringContaining("slow.pdf did not finish"),
  });
  await vi.waitFor(
    async () => expect(await readdir(downloads)).toEqual(["my-own-report.pdf", "slow.pdf"]),
    10_000,
  );
}, 60_000);

test("a snapshot says what it left out and which frames it did not read", async () => {
  const browser = track(await openBrowser({ direct: true, home: await tempRoot() }));
  const many = await browser.page({ url: `${portal.url}/many` });
  const head = await many.snapshot();
  expect(Object.keys(head.refs)).toHaveLength(400);
  expect(head.tree.split("\n").at(-1)).toBe("[51 more lines; continue with --from 400]");
  const rest = await many.snapshot({ from: 400 });
  expect(Object.values(rest.refs).map(({ name }) => name)).toEqual(
    Array.from({ length: 51 }, (_, i) => `Item ${i + 401}`),
  );
  expect(await gestures(many).click("@e430")).toMatchObject({ outcome: "done" });

  const framed = await browser.page({ url: `${portal.url}/framed` });
  expect((await framed.snapshot()).tree).toBe(
    '@e1 button "Outer"\niframe "Inside" [contents not read]',
  );
}, 60_000);

test("closing the window of a temporary browser leaves nothing for the next launch, and other profiles stay", async () => {
  const root = await tempRoot();
  const home = join(root, "home");
  const launch = () => openBrowser({ direct: true, home, id: "portal", lifetime: "session" });
  const closeWindow = async (session: BrowserSession) => {
    await session.send("Browser.close").catch(() => undefined);
    await vi.waitFor(() => expect(session.disconnected.aborted).toBe(true), 5_000);
  };

  const first = await launch();
  await first.page({ url: `${portal.url}/cookie` });
  await closeWindow(first);
  const second = track(await launch());
  expect(second.info.profile).not.toBe(first.info.profile);
  expect(existsSync(first.info.profile!)).toBe(false);
  const page = await second.page({ url: `${portal.url}/who` });
  expect(await page.evaluate(() => document.body.innerText)).toBe("cookie:[]");
  await closeWindow(second);
  expect(await listBrowsers({ home, direct: true })).toEqual([]);
  expect(existsSync(join(home, "portal"))).toBe(false);

  const profile = join(home, "portal", "temp-mine", "profile");
  const kept = await openBrowser({ direct: true, home, id: "portal", profile });
  await closeWindow(kept);
  await listBrowsers({ home, direct: true });
  expect(existsSync(join(profile, "Local State"))).toBe(true);
}, 60_000);

test("a page opened with a url has loaded", async () => {
  const browser = track(await openBrowser({ direct: true, home: await tempRoot() }));
  const page = await browser.page({ url: `${portal.url}/late?ms=800` });
  await page.snapshot();
  expect(await gestures(page).click("@e1")).toMatchObject({ outcome: "done" });
  expect(await page.evaluate(() => document.title)).toBe("Pressed");
}, 30_000);

test("the CLI refuses options it does not know instead of ignoring them", async () => {
  const home = await tempRoot();
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const refusal = async (...args: string[]) =>
    promisify(execFile)(process.execPath, [cli, ...args, "--home", home, "--direct"]).then(
      () => "accepted",
      (error: { stderr: string }) => (JSON.parse(error.stderr) as { message: string }).message,
    );
  expect(await refusal("launch", "--unthrottled")).toContain("--unthrottled was removed");
  expect(await refusal("launch", "--mute-audio")).toContain("after a lone --");
  expect(await refusal("list", "--client-id", "x")).toContain("Unknown option --client-id");
  expect(await listBrowsers({ home, direct: true })).toEqual([]);

  const session = track(await openBrowser({ direct: true, home, id: "cli", lifetime: "session" }));
  const [target] = await session.targets();
  expect(await refusal("events", "cli", "--target", target!.id)).toContain(
    "events requires --method",
  );
}, 60_000);

test("text reads what is visible, pages like snapshot, and refuses a selector that shows nothing", async () => {
  const browser = track(await openBrowser({ direct: true, home: await tempRoot() }));
  const page = await browser.page({ url: portal.url });
  await page.evaluate(() => {
    document.body.innerHTML = `<h1>Fans</h1><table><tr><td>EF-1</td><td>450 CFM</td></tr></table>
      <p hidden>Not shown</p><pre>${Array.from({ length: 500 }, (_, i) => `row ${i + 1}`).join("\n")}</pre>`;
    return true;
  });
  expect((await page.text({ selector: "table" })).text).toBe("EF-1\t450 CFM");
  const head = (await page.text()).text.split("\n");
  expect(head).toHaveLength(401);
  expect(head.join("\n")).not.toContain("Not shown");
  expect(head.at(-1)).toMatch(/^\[\d+ more lines; continue with --from 400\]$/);
  expect((await page.text({ from: 400 })).text.split("\n").at(-1)).toBe("row 500");
  for (const selector of ["p", "#absent", "]["])
    await expect(page.text({ selector })).rejects.toMatchObject({ code: "ElementNotFound" });
}, 30_000);

test("the CLI opens, reads, types from a file and uploads, and each refusal says what to try", async () => {
  const root = await tempRoot();
  const home = join(root, "home");
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const run = (...args: string[]) =>
    promisify(execFile)(process.execPath, [cli, ...args, "--home", home, "--direct"]).then(
      ({ stdout }) => ({ code: 0, out: stdout, json: JSON.parse(stdout) }),
      (error: { code: number; stdout: string; stderr: string }) => ({
        code: error.code,
        out: error.stdout + error.stderr,
        json: JSON.parse(error.stdout || error.stderr),
      }),
    );
  track(await openBrowser({ direct: true, home, id: "cli", lifetime: "session" }));
  const form = join(root, "form.html");
  await writeFile(
    form,
    "<title>Form</title><input id=pass type=password value=old maxlength=12><input id=file type=file><p>Ready",
  );
  const opened = await run("cli", "open", pathToFileURL(form).href);
  expect(opened.json).toEqual({
    target: expect.any(String),
    url: pathToFileURL(form).href,
    title: "Form",
  });
  const at = ["--target", opened.json.target];
  expect((await run("cli", "text", ...at)).json.text).toBe("Ready");

  const secret = join(root, "secret.txt");
  await writeFile(secret, "\uFEFFMarker-9c1d\r\n");
  const type = ["cli", "type", ...at, "--selector", "#pass"];
  expect((await run(...type, "--text", "x".repeat(20))).json).toMatchObject({
    outcome: "mismatch",
    had: 3,
    typed: 20,
    has: 12,
    next: expect.stringContaining("--replace"),
  });
  const again = await run(...type, "--text-file", secret, "--replace");
  expect(again).toMatchObject({ code: 0, json: { outcome: "done" } });
  const page = await (
    await connectBrowser("cli", { home, direct: true })
  ).page({
    targetId: opened.json.target,
  });
  expect(await page.evaluate(() => document.querySelector<HTMLInputElement>("#pass")!.value)).toBe(
    "Marker-9c1d",
  );
  const both = await run(...type, "--text", "Marker-9c1d", "--text-file", secret);
  expect(both).toMatchObject({ code: 1, json: { message: expect.stringContaining("not both") } });
  const dashes = await run(...type, "--text", "--Marker-9c1d");
  expect(dashes.code).toBe(1);
  expect(dashes.out + both.out).not.toContain("Marker-9c1d");

  const upload = ["cli", "upload", ...at, "--selector", "#file", "--file"];
  expect((await run(...upload, secret)).json).toMatchObject({ files: ["secret.txt"], count: 1 });
  expect((await run(...upload, join(root, "missing.pdf"))).json.message).toContain("No file at");
  expect((await run("cli", "text", "--target", "nope")).json.message).toContain("Run targets");
  expect((await run("cli", "open", "example.com")).json.message).toContain("full address");
  const tabs = async () =>
    ((await run("targets", "cli")).json as { id: string; type: string }[])
      .filter(({ type }) => type === "page")
      .map(({ id }) => id)
      .sort();
  const before = await tabs();
  expect((await run("cli", "open", "http://127.0.0.1:1/")).json).toMatchObject({
    error: "NavigationFailed",
  });
  expect((await run("cli", "open", `${portal.url}/file?name=a.pdf`)).json.message).toContain(
    "download --url",
  );
  expect(await tabs()).toEqual(before);
  const save = (path: string) =>
    run("cli", "download", ...at, "--url", `${portal.url}${path}`, "--dir", join(root, "saved"));
  expect((await save("/sheet")).json).toMatchObject({ filename: "sheet.pdf", bytes: 9 });
  expect((await save("/locked")).json).toMatchObject({
    error: "NotAFile",
    message: expect.stringContaining("answered 401"),
  });
  expect((await save("/who")).json.message).toContain("is a page, not a file");
  expect((await run("gone", "text", ...at)).json.message).toContain("Run list");
}, 120_000);

test("a second launch of the saved profile joins it, and each stop leaves the other's tabs open", async () => {
  const home = await tempRoot();
  const launch = (mode: "headless" | "visible" = "headless") =>
    openBrowser({ direct: true, home, mode, persistent: true, lifetime: "session" });
  const first = track(await launch());
  const second = track(await launch());
  expect(first.info).toMatchObject({ custody: "owned" });
  expect(second.info).toMatchObject({ custody: "attached", endpoint: first.info.endpoint });
  expect(second.info.id).not.toBe(first.info.id);
  await expect(launch("visible")).rejects.toMatchObject({
    code: "ProfileBusy",
    message: expect.stringContaining(first.info.id),
  });

  const one = await first.page({ url: `${portal.url}/late` });
  const two = await second.page({ url: `${portal.url}/late` });
  await first.close();
  expect(await two.evaluate(() => document.title)).toBe("Portal");
  await vi.waitFor(async () =>
    expect((await second.targets()).map(({ id }) => id)).not.toContain(one.targetId),
  );

  const third = track(await launch());
  expect(third.info).toMatchObject({ custody: "owned", endpoint: second.info.endpoint });
  await second.close();
  await vi.waitFor(async () =>
    expect((await third.targets()).map(({ id }) => id)).not.toContain(two.targetId),
  );
  await third.close();
  expect(await listBrowsers({ home, direct: true })).toEqual([]);
  const next = track(await launch());
  expect(next.info.endpoint).not.toBe(first.info.endpoint);
}, 60_000);
