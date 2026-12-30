import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { connectCdp, type CdpClient } from "../src/cdp.ts";
import { gestures, openBrowser, type BrowserPage } from "../src/index.ts";
import { ensureWindowViewport } from "../src/session.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const canvas =
  "data:text/html,<canvas width=300 height=200></canvas><script>const g=document.querySelector('canvas').getContext('webgl');(function f(){g.clear(g.COLOR_BUFFER_BIT);requestAnimationFrame(f)})()</script>";

const framesIn2s = (page: BrowserPage) =>
  page.evaluate(async () => {
    let frames = 0;
    let on = true;
    const tick = () => {
      frames++;
      if (on) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    await new Promise((done) => setTimeout(done, 2000));
    on = false;
    return frames;
  });

test("a headless window renders frames and holds its launch viewport across screenshots", async () => {
  const want = { width: 1600, height: 900 };
  const session = await openBrowser({ mode: "headless", viewport: want, direct: true });
  try {
    const targetId = (await session.targets()).find((target) => target.type === "page")!.id;
    const read = async () => {
      const page = await session.page({ targetId });
      try {
        return await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      } finally {
        await page.release();
      }
    };
    expect(await read()).toEqual(want);
    const page = await session.page({ targetId });
    const shots = await mkdtemp(join(tmpdir(), "pe-viewport-"));
    roots.push(shots);
    const g = gestures(page);
    expect((await g.shot(join(shots, "page.png"))).outcome).toBe("done");
    expect((await g.shot(join(shots, "body.png"), "body")).outcome).toBe("done");
    await page.release();
    expect(await read()).toEqual(want);

    const animPage = await session.page({ url: canvas });
    expect(await framesIn2s(animPage)).toBeGreaterThan(20);
    await animPage.release();
  } finally {
    await session.close();
  }
});

test("a window that resizes late still ends at the asked size, and one that cannot says so", async () => {
  const session = await openBrowser({ mode: "headless", direct: true });
  const client = await connectCdp(session.info.endpoint);
  try {
    const targetId = (await session.targets()).find((target) => target.type === "page")!.id;
    const page = await session.page({ targetId });
    const size = () => page.evaluate(() => [innerWidth, innerHeight]);
    const resizing = (resize: (now: () => void) => void): CdpClient => ({
      ...client,
      async send(method, ...params) {
        if (!method.startsWith("Browser.set")) return client.send(method, ...params);
        resize(() => void client.send(method, ...params));
        return undefined as never;
      },
    });
    const late = resizing((now) => setTimeout(now, 600));
    await ensureWindowViewport(late, targetId, { width: 1600, height: 1000 }, true);
    expect(await size()).toEqual([1600, 1000]);
    await new Promise((done) => setTimeout(done, 1_000));
    expect(await size()).toEqual([1600, 1000]);
    await expect(
      ensureWindowViewport(
        resizing(() => {}),
        targetId,
        { width: 900, height: 700 },
        true,
      ),
    ).rejects.toMatchObject({
      code: "ViewportError",
      message: expect.stringContaining("settled at 1600x1000 instead of requested 900x700"),
    });
    await page.release();
  } finally {
    await client.close();
    await session.close();
  }
});

test.skipIf(process.platform === "win32")(
  "a launched process that never opens its debugging port is stopped, whoever owns its lifetime",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "pe-silent-browser-"));
    roots.push(home);
    const executablePath = join(home, "silent.sh");
    const pidFile = join(home, "silent.pid");
    await writeFile(executablePath, `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 300\n`, {
      mode: 0o755,
    });
    for (const lifetime of ["caller", "session"] as const) {
      await expect(
        openBrowser({ direct: true, home, executablePath, lifetime, timeoutMs: 1_000 }),
      ).rejects.toMatchObject({
        code: "Timeout",
        message: expect.stringContaining("already be open"),
      });
      const pid = Number(await readFile(pidFile, "utf8"));
      expect(() => process.kill(pid, 0)).toThrow("ESRCH");
    }
  },
  30_000,
);
