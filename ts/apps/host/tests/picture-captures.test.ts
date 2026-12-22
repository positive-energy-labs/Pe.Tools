import { createHash } from "node:crypto";
import { mkdir, readdir, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpRouter } from "effect/http";
import { Context } from "effect";
import { expect, test } from "vite-plus/test";
import { closeAllSharedPeDbs } from "@pe/host-internal/sqlite";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { capturesRoute, PictureCaptureStore } from "../src/captures-route.ts";
import { pictureCaptures } from "./effect-test.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);
const sha = createHash("sha256").update(png).digest("hex");
const facts = {
  origin: "human",
  view: {},
  document: {},
  focus: null,
  registration: { imageSha256: sha },
  marks: [],
};
const fixture = async () => join(await mkdtemp(join(tmpdir(), "pe-picture-")), "captures");

test("only completed takes append receipts, and a damaged PNG cannot satisfy a receipt", async () => {
  const root = await fixture();
  const pictures = pictureCaptures(root);
  await expect(pictures.keep(Buffer.from("changed"), facts)).rejects.toThrow(/registration/);
  const stop = new AbortController();
  const pending = pictures.keep(png, facts, stop.signal);
  stop.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(await pictures.list()).toEqual([]);

  const [a, b] = await Promise.all([pictures.keep(png, facts), pictures.keep(png, facts)]);
  expect(a.id).not.toBe(b.id);
  expect(a.url).toBe(b.url);
  expect(await readdir(join(root, "blobs"))).toEqual([`${sha}.png`]);
  closeAllSharedPeDbs();
  const reopened = pictureCaptures(root);
  expect(await reopened.list()).toEqual(expect.arrayContaining([a, b]));
  await writeFile(join(root, "blobs", `${sha}.png`), "damaged");
  expect(await reopened.blob(sha)).toBeNull();
  await reopened.adopt(png);
  expect(await reopened.blob(sha)).toEqual(png);
  expect(await reopened.list()).toHaveLength(2);
});

test.skipIf(process.platform !== "linux")(
  "a full GiB of other files cannot block a picture or redirect its URL",
  async () => {
    const root = await fixture();
    const blobs = join(root, "blobs");
    await mkdir(blobs, { recursive: true });
    const sparse = join(blobs, "other");
    await writeFile(sparse, "");
    await truncate(sparse, 1024 ** 3 + 1);
    const pictures = pictureCaptures(root);
    const receipt = await pictures.keep(png, facts);
    const web = HttpRouter.toWebHandler(capturesRoute);
    const get = (store: PictureCaptureStore["Service"]) =>
      web.handler(
        new Request("http://host" + receipt.url),
        Context.make(PictureCaptureStore, store),
      );
    try {
      const response = await get(pictures);
      expect(response.status).toBe(200);
      expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
      const redirected = await fixture();
      await symlink(root, redirected, "dir");
      const linked = pictureCaptures(redirected);
      expect((await get(linked)).status).toBe(404);
      await expect(linked.keep(png, facts)).rejects.toThrow(/artifact/);
      expect(await linked.list()).toEqual([]);
    } finally {
      await web.dispose();
    }
  },
);
