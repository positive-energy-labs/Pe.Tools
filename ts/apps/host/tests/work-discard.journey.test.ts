import { documentKeySchema } from "@pe/host-contracts/agent";
import { peDbFixture, workStoreFixture } from "./storage.ts";
import { readSubject } from "@pe/host-internal/sqlite";
import { mkdtempWork as mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { bindWork, workKey } from "@pe/host-contracts/agent";

import { createPeRoutes } from "../src/pe-routes.ts";
import { human, actAs } from "./callers.ts";

test("D rule 5 opens discarded disk Work empty and saves the first edit without retaining old bytes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-work-discard-http-"));
  const key = bindWork("discard-journey", documentKeySchema.parse("test")),
    targetKey = workKey(key);
  const spec = {
    route: key.route,
    scopeKind: "document" as const,
    title: "Work",
    description: "Authored Work",
    schemaVersion: 2,
    schema: z.object({ note: z.string().default("") }),
  };
  const store = workStoreFixture(dir);
  const request = (method: string, suffix = "", body?: unknown) =>
    new Request(`http://host/pe/route-state/${key.route}${suffix}?target=test`, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
  try {
    // The old stamp is rejected even when the document otherwise fits today's schema. Undecodable
    // bytes and a record naming another address are not representable in pe.db rows.
    const old = {
      version: 1,
      schemaVersion: 1,
      revision: 7,
      doc: { note: "OLD WORK MUST DISAPPEAR" },
      history: [],
    };
    const stored = () => readSubject(peDbFixture(dir).db, key.route, targetKey);
    for (const value of [old]) {
      await store.setState({ targetKey, route: key.route, value });
      const app = createPeRoutes({ store, registrations: [{ spec }] });
      const opened = await app.fetch(request("GET"));
      expect(opened.status).toBe(200);
      expect(await opened.json()).toMatchObject({ doc: { note: "" }, revision: 0 });
      const saved = await actAs(human, () =>
        app.fetch(
          request("POST", "/apply", {
            patches: [{ path: ["note"], value: "First edit" }],
            expectedRevision: 0,
            press: crypto.randomUUID(),
          }),
        ),
      );
      expect(saved.status).toBe(200);
      expect(await saved.json()).toMatchObject({ ok: true, revision: 1 });
      const reopened = createPeRoutes({ store, registrations: [{ spec }] });
      expect(await (await reopened.fetch(request("GET"))).json()).toMatchObject({
        doc: { note: "First edit" },
        revision: 1,
      });
      expect(JSON.stringify(stored())).not.toContain("MUST DISAPPEAR");
      expect(stored()).toMatchObject({
        schemaVersion: 2,
        revision: 1,
        doc: { note: "First edit" },
      });
      expect((await app.fetch(request("POST", "/start-fresh", {}))).status).toBe(404);
      expect((await app.fetch(request("GET", "/salvage"))).status).toBe(404);
    }
    // A failed disk access has a different boundary: it must not become empty Work.
    const io = createPeRoutes({
      registrations: [{ spec }],
      store: {
        ...store,
        getState: async () => {
          throw Object.assign(Error("disk access denied"), { code: "EACCES" });
        },
      },
    });
    const failed = await io.fetch(request("GET"));
    expect(failed.status).toBe(403);
    expect(await failed.json()).toMatchObject({ error: { message: "disk access denied" } });
    expect(stored()).toMatchObject({ revision: 1, doc: { note: "First edit" } });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
