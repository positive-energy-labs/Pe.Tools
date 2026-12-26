import {
  canonicalTargetKey,
  parameterValuesWork,
  type CanonicalTarget,
} from "@pe/host-contracts/agent";
import { sharedPeDb } from "@pe/host-internal/sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { bootSpaceHost } from "./space-host.ts";
import { DOC, FENCE } from "./space-snapshot-fixtures.ts";

test("a failed adoption record rolls back Work, then retry publishes both once", async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), "pe-adopt-atomic-"));
  const human = mintContext({ kind: "human", via: "local" });
  const host = await bootSpaceHost({
    stateRoot,
    doc: DOC,
    fence: FENCE,
    sessions: false,
    reply: () => null,
  });
  try {
    const point = await host.http("/pe/history", { kind: "captured", document: DOC }, human);
    const fork = await host.http(
      "/pe/alternatives",
      { document: DOC, point: point.json.id, name: "Winner" },
      human,
    );
    const path = `/pe/alternatives/${fork.json.alternativeId}`;
    const key = parameterValuesWork(DOC);
    const target: CanonicalTarget = {
      ownerKind: "element",
      stableTargetId: "duct-1",
      parameterId: -1002001,
      scope: "instance",
    };
    const doc = {
      targets: {
        [canonicalTargetKey(target)]: {
          target,
          name: "Comments",
          edit: { value: "Review", by: "human" },
        },
      },
    };
    const revised = await host.http(
      path + "/work",
      { expectedRevision: 0, work: [{ key, doc }] },
      human,
    );
    expect(revised.status, revised.text).toBe(200);
    const db = sharedPeDb(host.dbPath).raw;
    const live = () =>
      db.prepare("SELECT kind, revision, doc_json FROM subject ORDER BY kind").all();
    const adoptions = () => db.prepare("SELECT value FROM kv WHERE ns = 'alternative_adopt'").all();
    const effects = () => ({
      edits: db.prepare("SELECT record_json FROM work_edit").all(),
      facts: db
        .prepare("SELECT seq FROM host_fact WHERE kind IN ('work','reading') ORDER BY seq")
        .all(),
    });
    const before = live();
    const previous = effects();
    db.exec(`CREATE TEMP TRIGGER fail_provenance BEFORE INSERT ON kv
             WHEN NEW.ns = 'alternative_adopt' BEGIN SELECT RAISE(ABORT, 'provenance unavailable'); END`);
    const adopt = () => host.http(path + "/adopt", { expectedRevision: 1 }, human);
    const refused = await adopt();
    expect(live()).toEqual(before);
    expect(adoptions()).toEqual([]);
    expect(effects()).toEqual(previous);
    expect(refused.status, refused.text).toBe(503);
    expect(refused.text).toContain("journal.storage");
    db.exec("DROP TRIGGER fail_provenance");
    const retry = await adopt();
    expect(retry.status, retry.text).toBe(200);
    expect(retry.json.kind).toBe("adopted");
    expect(effects().edits).toHaveLength(previous.edits.length + 1);
    expect(effects().facts).toHaveLength(previous.facts.length + 2);
    expect(live().map((row) => JSON.parse(String(row.doc_json)))).toEqual([doc]);
    expect(adoptions().map((row) => JSON.parse(String(row.value)))).toMatchObject([
      { kind: "adopted", revision: 1, published: [{ key, revision: 1 }], skipped: [] },
    ]);
  } finally {
    await host.close();
    retireContext(human);
    rmSync(stateRoot, { recursive: true, force: true });
  }
}, 30000);
