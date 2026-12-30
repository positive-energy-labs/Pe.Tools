import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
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
  stateKind,
  StateUnavailable,
  storedFiles,
  updateState,
} from "@pe/host-contracts/node/kinds";
import { stateTree } from "@pe/host-contracts/node/service-identity";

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

test("copies and cross-role handles cannot authorize file access, including cache setup", async () => {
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
  expect(() => updateState(fence, () => ({ n: 1 }))).toThrow(StateUnavailable);
  expect(readFileSync(file.path, "utf8")).toBe("{");
  storedFiles.updateFence(fence, (current) => {
    expect(current).toMatchObject({ kind: "unavailable", error: expect.any(StateUnavailable) });
    return { n: 3 };
  });
  expect(read(fence)).toMatchObject({ kind: "ok", value: { n: 3 } });
  const log = join(tree.state, "records");
  writeFileSync(log, "torn");
  appendStateLine(log, "saved");
  expect(readFileSync(log, "utf8")).toBe("torn\nsaved\n");
});
