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
import { bootSpaceHost, design, designed } from "./space-host.ts";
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
    const { alternativeId } = await designed(host, human, "fork", {
      document: DOC,
      point: point.json.id,
      name: "Winner",
    });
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
    await designed(host, human, "edit", {
      alternativeId,
      expectedRevision: 0,
      work: [{ key, doc }],
    });
    const db = sharedPeDb(host.dbPath).raw;
    const live = () =>
      db.prepare("SELECT kind, revision, doc_json FROM subject ORDER BY kind").all();
    const adoptions = () => db.prepare("SELECT value FROM kv WHERE ns = 'alternative_adopt'").all();
    const effects = () => ({
      edits: db.prepare("SELECT record_json FROM work_edit").all(),
      facts: db
        .prepare(`SELECT payload_json FROM host_fact WHERE kind = 'work'
             OR (kind = 'reading' AND payload_json LIKE '%"key":"document:%') ORDER BY seq`)
        .all(),
    });
    const before = live();
    const previous = effects();
    db.exec(`CREATE TEMP TRIGGER fail_provenance BEFORE INSERT ON kv
             WHEN NEW.ns = 'alternative_adopt' BEGIN SELECT RAISE(ABORT, 'provenance unavailable'); END`);
    const adopt = () => design(host, human, "adopt", { alternativeId, expectedRevision: 1 });
    const refused = await adopt();
    expect(live()).toEqual(before);
    expect(adoptions()).toEqual([]);
    expect(effects()).toEqual(previous);
    expect(refused.ok, refused.text).toBe(false);
    expect(refused.text).toContain("pe.db work.put-all failed");
    db.exec("DROP TRIGGER fail_provenance");
    const retry = await adopt();
    expect(retry.value?.kind, retry.text).toBe("adopted");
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
