import { createHash } from "node:crypto";
import { mkdir, readdir, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RequestIdentity, RunRegistry } from "@pe/host-core";
import { HttpRouter } from "effect/http";
import { Context, Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { closeAllSharedPeDbs } from "@pe/host-internal/sqlite";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { evidenceRoutes } from "../src/evidence/routes.ts";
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
const reqCtx = Context.make(RequestIdentity, {
  requestId: "req-pic",
  caller: { kind: "human", via: "local" },
  readOnly: false,
}).pipe(
  Context.add(RunRegistry, {
    open: () => Effect.void,
    apply: () => Effect.void,
    assertRunAdmission: () => Effect.void,
  }),
);

test("only completed takes append receipts, and a damaged PNG cannot satisfy a receipt", async () => {
  const root = await fixture();
  const pictures = pictureCaptures(root);
  await expect(pictures.keep(Buffer.from("changed"), facts)).rejects.toThrow(/registration/);
  const stop = new AbortController();
  const pending = pictures.keep(png, facts, stop.signal);
  stop.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(await pictures.listCaptures()).toEqual([]);

  const [a, b] = await Promise.all([pictures.keep(png, facts), pictures.keep(png, facts)]);
  expect(a.id).not.toBe(b.id);
  expect(a.url).toBe(b.url);
  expect(await readdir(join(root, "blobs", "sha256", sha.slice(0, 2)))).toEqual([sha]);
  closeAllSharedPeDbs();
  const reopened = pictureCaptures(root);
  expect(await reopened.listCaptures()).toEqual(expect.arrayContaining([a, b]));
  await writeFile(join(root, "blobs", "sha256", sha.slice(0, 2), sha), "damaged");
  expect(await reopened.blob(sha)).toBeNull();
  await reopened.adopt(png);
  expect(await reopened.blob(sha)).toEqual(png);
  expect(await reopened.listCaptures()).toHaveLength(2);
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
    const web = HttpRouter.toWebHandler(evidenceRoutes({ store: pictures }));
    try {
      const response = await web.handler(new Request("http://host" + receipt.url), reqCtx);
      expect(response.status).toBe(200);
      expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
      const redirected = await fixture();
      await mkdir(redirected, { recursive: true });
      await symlink(blobs, join(redirected, "blobs"), "dir");
      const linked = pictureCaptures(redirected);
      const linkedWeb = HttpRouter.toWebHandler(evidenceRoutes({ store: linked }));
      try {
        expect(
          (await linkedWeb.handler(new Request("http://host" + receipt.url), reqCtx)).status,
        ).toBe(404);
      } finally {
        await linkedWeb.dispose();
      }
      await expect(linked.keep(png, facts)).rejects.toThrow(/link|CAS/i);
      expect(await linked.listCaptures()).toEqual([]);
    } finally {
      await web.dispose();
    }
  },
);
