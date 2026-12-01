// @vitest-environment jsdom
import { expect, test } from "vite-plus/test";
import { waitFor } from "@testing-library/react";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { hostList, testShell } from "./kernel-places.test-support";
import type { Readings } from "#/host/resource-stream";

const tab = {
  id: "00000000-0000-4000-8000-000000000001",
  route: "fans",
  document: null,
  work: null,
  fields: {},
  at: "2026-11-13T00:00:00Z",
};
test("malformed publication metadata cannot replace the decoded host list", async () => {
  const host = hostList();
  host.seed([tab]);
  let accept: Parameters<Readings["subscribe"]>[1] = () => {};
  const places = testShell(host, {
    ...host.stream,
    subscribe: (request, listener) => {
      accept = listener;
      return host.stream.subscribe(request, listener);
    },
  });
  const stop = places.start();
  try {
    await waitFor(() => expect(places.read().ready).toBe(true));
    expect(() => accept({ kind: "snapshot", key: "places", value: null })).not.toThrow();
    expect(places.read().places).toEqual([tab]);
  } finally {
    stop();
  }
});
test("a second client on the host stream sees a Place added by the first", async () => {
  const host = hostList();
  const a = testShell(host),
    b = testShell(host);
  const stops = [a.start(), b.start()];
  try {
    await waitFor(() => expect(a.read().ready && b.read().ready).toBe(true));
    await a.root.actPlace({ kind: "open-place", reads: {}, ...tab });
    await waitFor(() => expect(b.read().places).toEqual([tab]));
    expect(host.read()).toEqual([tab]);
  } finally {
    stops.forEach((stop) => stop());
  }
});
test("web source contains no retired browser list key", () => {
  const source = join(import.meta.dirname, "..");
  const matches = globSync("**/*", { cwd: source, withFileTypes: true })
    .flatMap((entry) => (entry.isFile() ? [join(entry.parentPath, entry.name)] : []))
    .filter((path) => readFileSync(path, "utf8").includes("pe" + ".places"));
  expect(matches).toEqual([]);
});
test("two windows can focus different Places without writing the host list", () => {
  const host = hostList();
  const a = testShell(host),
    b = testShell(host);
  a.root.focus("first");
  b.root.focus("second");
  expect(a.read().focus).toBe("first");
  expect(b.read().focus).toBe("second");
  expect(host.read()).toEqual([]);
});
