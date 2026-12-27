import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { z } from "zod";
import {
  appendStateLine,
  createStateCache,
  homeKind,
  read,
  sha256Hex,
  stateKind,
  StateRejected,
  StateUnavailable,
  storedFiles,
  updateState,
} from "@pe/host-contracts/node/kinds";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { writeArtifact } from "./write-artifact.ts";

const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "pe-state-"));
  roots.push(root);
  const tree = stateTree(root);
  mkdirSync(tree.state);
  return { root, tree };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const spec = {
  place: () => "value",
  segments: () => ["value.json"],
  schema: z.object({ n: z.number() }),
};
const picture = stateKind({
  place: (_name: string) => "picture",
  segments: (name: string) => ["blobs", name],
  schema: z.unknown(),
});

test("copies and cross-role handles cannot authorize file access, including cache and artifact setup", async () => {
  const { root, tree } = fixture();
  const home = homeKind(spec).in(tree.home({ tier: "user", root: join(root, "home") }));
  const file = stateKind(spec).in(tree);
  expect(Object.isFrozen(file) && Object.isFrozen(file.kind)).toBe(true);
  expect(() => read({ ...file } as typeof file)).toThrow(/kind-minted/);
  expect(() => storedFiles.writeHome(file as unknown as typeof home, "{}", null)).toThrow(
    /kind-minted/,
  );
  expect(() => updateState(home as unknown as typeof file, () => ({ n: 1 }))).toThrow(
    /kind-minted/,
  );
  const fake = { ...file, path: home.path } as unknown as typeof file;
  expect(() => updateState(fake, () => ({ n: 1 }))).toThrow(/kind-minted/);
  expect(() => createStateCache(fake, (value) => value).read()).toThrow(/kind-minted/);
  await expect(writeArtifact(dirname(home.path), fake, "{}")).rejects.toThrow(/kind-minted/);
  await expect(
    writeArtifact(dirname(home.path), home as unknown as typeof file, "{}"),
  ).rejects.toThrow(/kind-minted/);
  expect(existsSync(dirname(home.path))).toBe(false);
  expect(existsSync(file.path)).toBe(false);
});

test("creating a home file where a folder already sits is refused and leaves the folder alone", () => {
  const { root, tree } = fixture();
  const home = homeKind(spec).in(tree.home({ tier: "user", root: join(root, "home") }));
  mkdirSync(join(home.path, "kept"), { recursive: true });
  writeFileSync(join(home.path, "kept", "note.txt"), "mine");
  expect(() => storedFiles.writeHome(home, '{"n":1}', null)).toThrow(
    expect.objectContaining({ code: "EISDIR" }),
  );
  expect(readdirSync(dirname(home.path))).toEqual(["value.json"]);
  expect(readFileSync(join(home.path, "kept", "note.txt"), "utf8")).toBe("mine");
});

test("sync and async state reads share only exact bytes, including confirmed commits", async () => {
  const { tree } = fixture();
  const file = stateKind(spec).in(tree);
  const cache = createStateCache(file, (value) => value);
  expect(cache.read()).toEqual({ kind: "missing" });
  const first = updateState(file, () => ({ n: 1 }))!;
  cache.committed(first, JSON.stringify(first));
  expect(await cache.readAsync()).toEqual({ kind: "ok", value: first });
  const seen = cache.read();
  expect(seen.kind === "ok" && seen.value).toBe(first);
  writeFileSync(file.path, '{"n":2}');
  const fresh = await cache.readAsync();
  expect(fresh).toEqual({ kind: "ok", value: { n: 2 } });
  expect(cache.read()).toEqual(fresh);
  rmSync(file.path);
  expect(await cache.readAsync()).toEqual({ kind: "missing" });
  mkdirSync(file.path);
  expect(cache.read()).toMatchObject({ kind: "unavailable", error: expect.any(StateUnavailable) });
  expect(await cache.readAsync()).toMatchObject({
    kind: "unavailable",
    error: expect.any(StateUnavailable),
  });
});

test("torn state follows its declared discard, keep or fence policy and logs resume on a new line", () => {
  const { tree } = fixture();
  const file = stateKind(spec).in(tree);
  writeFileSync(file.path, "{");
  expect(read(file)).toEqual({ kind: "missing" });
  const keep = stateKind({ ...spec, onInvalid: "keep" }).in(tree);
  const fence = stateKind({ ...spec, onInvalid: "fence" }).in(tree);
  expect(() => updateState(keep, () => ({ n: 1 }))).toThrow(StateUnavailable);
  expect(() => updateState(fence, () => ({ n: 1 }))).toThrow(StateRejected);
  expect(readFileSync(file.path, "utf8")).toBe("{");
  storedFiles.updateFence(fence, (current) => {
    expect(current).toMatchObject({ kind: "unavailable", error: expect.any(StateRejected) });
    return { n: 3 };
  });
  expect(read(fence)).toMatchObject({ kind: "ok", value: { n: 3 } });
  const log = join(tree.state, "records");
  writeFileSync(log, "torn");
  appendStateLine(log, "saved");
  expect(readFileSync(log, "utf8")).toBe("torn\nsaved\n");
});

test("picture publication snapshots bytes, deduplicates, repairs damage and refuses distinct valid evidence", async () => {
  const { tree } = fixture();
  const original = Buffer.from("picture");
  const file = picture.in(tree, sha256Hex(original) + ".png");
  const dir = dirname(file.path);
  const source = Buffer.from(original);
  const writing = writeArtifact(dir, file, source);
  source.fill(0);
  await Promise.all([writing, writeArtifact(dir, file, original)]);
  expect(readFileSync(file.path)).toEqual(original);
  writeFileSync(file.path, Buffer.alloc(original.length));
  await writeArtifact(dir, file, original);
  expect(readFileSync(file.path)).toEqual(original);
  const named = picture.in(tree, "named");
  await writeArtifact(dir, named, "1");
  await expect(writeArtifact(dir, named, "2")).rejects.toThrow(/ContentAddressCorruption/);
  expect(readFileSync(named.path, "utf8")).toBe("1");
});

test.skipIf(process.platform === "win32")(
  "outside picture leaves and ancestor links never receive writes",
  async () => {
    const { root, tree } = fixture();
    const outside = join(root, "outside");
    mkdirSync(outside);
    const file = picture.in(tree, "picture.png");
    const dir = dirname(file.path);
    mkdirSync(dir);
    const sentinel = join(outside, "sentinel");
    writeFileSync(sentinel, "original");
    symlinkSync(sentinel, file.path);
    await expect(writeArtifact(dir, file, "new")).rejects.toThrow();
    expect(readFileSync(sentinel, "utf8")).toBe("original");
    symlinkSync(outside, join(dir, "alias"));
    const nested = stateKind({ ...spec, segments: () => ["blobs", "alias", "child", "value"] }).in(
      tree,
    );
    await expect(writeArtifact(dir, nested, "{}")).rejects.toThrow();
    expect(existsSync(join(outside, "child"))).toBe(false);
    await expect(writeArtifact(outside, file, "new")).rejects.toThrow();
  },
);

test.skipIf(process.platform === "win32")(
  "a redirected picture root cannot publish into a Home",
  async () => {
    const { root, tree } = fixture();
    const outside = join(root, "home");
    mkdirSync(outside);
    const file = picture.in(tree, "picture.png");
    symlinkSync(outside, dirname(file.path));
    await expect(writeArtifact(dirname(file.path), file, "new")).rejects.toThrow();
    expect(existsSync(join(outside, "picture.png"))).toBe(false);
  },
);

test("a picture source that changed since capture cannot occupy its original digest", async () => {
  const { tree } = fixture();
  const file = picture.in(tree, sha256Hex("original") + ".png");
  await expect(writeArtifact(dirname(file.path), file, "different")).rejects.toThrow();
  expect(existsSync(file.path)).toBe(false);
});
