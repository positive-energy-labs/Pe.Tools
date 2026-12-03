import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { mkdtempWork as mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { bindWork, familiesRouteState, workKey } from "@pe/agent-contracts";
import { ductsDocumentSchema } from "@pe/ducts-contract/system-work";
import { fansRouteState } from "@pe/fans-contract/fans";
import {
  decode,
  subjectCode,
  uniqueIdSchema,
} from "../../../packages/agent-contracts/src/subject-ref.ts";

import { createPeRoutes } from "../src/pe-routes.ts";
import { fileRouteDocumentStore } from "../src/route-document-store.ts";
import { actAs, human } from "./callers.ts";

function workRequests<Doc>(app: () => ReturnType<typeof createPeRoutes>, route: string) {
  const url = `http://host/pe/route-state/${route}`;
  return {
    open: async () => {
      const response = await app().fetch(new Request(url));
      expect(response.status, await response.clone().text()).toBe(200);
      return response.json() as Promise<{ revision: number; doc: Doc }>;
    },
    save: async (path: string[], value: unknown) => {
      const response = await actAs(human, () =>
        app().fetch(
          new Request(`${url}/apply`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              patches: [{ path, value }],
              expectedRevision: 0,
              press: crypto.randomUUID(),
            }),
          }),
        ),
      );
      expect(response.status, await response.clone().text()).toBe(200);
      const saved = await response.json();
      expect(saved, JSON.stringify(saved)).toMatchObject({ ok: true, revision: 1 });
    },
  };
}

test("Families Work with old tuple keys opens empty and the first canonical edit replaces it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-subject-ref-discard-"));
  const spec = { ...familiesRouteState, route: "subject-ref-discard" };
  const key = bindWork(spec.route, null),
    targetKey = workKey(key);
  const path = join(
    dir,
    `${createHash("sha256").update(`${key.route}:${targetKey}`).digest("hex")}.json`,
  );
  const cell = { edit: { by: "human", value: { value: "3", storageType: "String" } } };
  const stored = (cellKey: string) =>
    JSON.stringify({
      format: "route-state-record-v2",
      targetKey,
      route: key.route,
      value: {
        version: 1,
        schemaVersion: 1,
        revision: 7,
        doc: { cells: { [cellKey]: cell } },
        history: [],
      },
    });
  const { open, save } = workRequests<{ cells: unknown }>(
    () =>
      createPeRoutes({
        store: fileRouteDocumentStore(stateFixture(dir)),
        registrations: [{ spec }],
      }),
    key.route,
  );
  try {
    const oldKey = '["F","T","P"]';
    const canonicalKey = 'name:["F","T"]#field:P';
    const rejected = stored(oldKey);
    await writeFile(path, rejected);
    const empty = await open();
    expect(empty.revision).toBe(0);
    expect(empty.doc.cells).toEqual({});
    expect(await readFile(path, "utf8")).toBe(rejected);
    expect(await readdir(dir)).toHaveLength(1);
    await save(["cells", canonicalKey, "edit"], { value: cell.edit.value });
    const opened = await open();
    expect(opened.revision).toBe(1);
    expect(opened.doc.cells).toEqual({
      [canonicalKey]: { edit: { ...cell.edit, at: expect.any(String), base: 0 } },
    });
    expect(JSON.parse(await readFile(path, "utf8")).value.doc.cells).toEqual(opened.doc.cells);
    expect(await readdir(dir)).toHaveLength(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the Work groups door refuses the old bare group spelling", () => {
  const scope = (groups: string[]) => ({
    writeIntent: { edit: { by: "human", value: { groups } } },
  });
  expect(ductsDocumentSchema.safeParse(scope(["g8718801"])).success).toBe(false);
  expect(ductsDocumentSchema.safeParse(scope(["group:g8718801"])).success).toBe(true);
});

test("fans Work with an ElementId cell opens empty and the first UniqueId port edit replaces it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-fans-discard-"));
  const spec = { ...fansRouteState, route: "fans-discard" };
  const key = bindWork(spec.route, null),
    targetKey = workKey(key);
  const path = join(
    dir,
    `${createHash("sha256").update(`${key.route}:${targetKey}`).digest("hex")}.json`,
  );
  const uid = uniqueIdSchema.parse("6d52156a-3876-4d76-b641-341454252f26-0000002a");
  const code = subjectCode({ keyKind: "UniqueId", key: uid, sub: { port: 2 } });
  const cell = { edit: { by: "human", value: { inWg: 0.2 } } };
  const rejected = JSON.stringify({
    format: "route-state-record-v2",
    targetKey,
    route: key.route,
    value: {
      version: 1,
      schemaVersion: spec.schemaVersion,
      revision: 7,
      doc: { terminalDrops: { "42": cell } },
      history: [],
    },
  });
  const { open, save } = workRequests<{ terminalDrops: unknown }>(
    () =>
      createPeRoutes({
        store: fileRouteDocumentStore(stateFixture(dir)),
        registrations: [{ spec }],
      }),
    key.route,
  );
  try {
    await writeFile(path, rejected);
    const empty = await open();
    expect(empty.revision).toBe(0);
    expect(empty.doc.terminalDrops).toEqual({});
    expect(await readFile(path, "utf8")).toBe(rejected);
    expect(await readdir(dir)).toHaveLength(1);
    expect(decode(code)).toEqual({
      ok: true,
      value: { keyKind: "UniqueId", key: uid, sub: { port: 2 } },
    });
    await save(["terminalDrops", code, "edit"], { value: cell.edit.value });
    const opened = await open();
    expect(opened.revision).toBe(1);
    expect(opened.doc.terminalDrops).toEqual({
      [code]: { edit: { ...cell.edit, at: expect.any(String), base: 0 } },
    });
    expect(JSON.parse(await readFile(path, "utf8")).value.doc.terminalDrops).toEqual(
      opened.doc.terminalDrops,
    );
    expect(await readdir(dir)).toHaveLength(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
