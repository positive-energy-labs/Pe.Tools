import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vite-plus/test";
import {
  attachBrowser,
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
