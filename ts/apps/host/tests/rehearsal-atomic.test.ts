import { sharedPeDb } from "@pe/host-internal/sqlite";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vite-plus/test";
import { rehearsalOutcome } from "../../../packages/host-core/tests/j9-fixtures.ts";
import { converted, PLACEMENT_REPORT } from "../../../packages/host-core/tests/j11-fixtures.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { bootSpaceHost } from "./space-host.ts";
import { DOC, FENCE } from "./space-snapshot-fixtures.ts";

test("after a crash at rehearsal commit the cited build uses only the admitted placement", async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), "pe-rehearsal-crash-"));
  const human = mintContext({ kind: "human", via: "local" });
  const rehearsalRunId = crypto.randomUUID();
  const issued: unknown[] = [];
  let host: Awaited<ReturnType<typeof bootSpaceHost>> | undefined;
  try {
    const writer = fileURLToPath(new URL("./rehearsal-crash-writer.ts", import.meta.url));
    const child = spawnSync(
      process.execPath,
      ["--import", "jiti/register", writer, stateRoot, rehearsalRunId],
      { encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "pipe"] },
    );
    expect(process.platform === "win32" ? child.status : child.signal, child.stderr).toBe(
      process.platform === "win32" ? 1 : "SIGKILL",
    );
    expect(existsSync(readFileSync(join(stateRoot, "committed"), "utf8"))).toBe(true);
    for (const name of ["cache.db", "cache.db-wal", "cache.db-shm", "cache"])
      rmSync(join(stateRoot, "state", name), { recursive: true, force: true });
    host = await bootSpaceHost({
      stateRoot,
      doc: DOC,
      fence: FENCE,
      sessions: true,
      reply: (key, body) => {
        if (key === "rehearsal.native-run")
          return rehearsalOutcome(
            {
              run: rehearsalRunId,
              alternative,
              recipeSha256: "a".repeat(64),
              documentKey: DOC,
              openingFence: FENCE,
              createdUniqueIds: [],
            },
            {
              placementDraft: { generation: converted(DOC).generation, digest: "checked" },
              placementReport: PLACEMENT_REPORT,
            },
          );
        if (key !== "placement.build") return null;
        issued.push(body);
        return converted(DOC);
      },
    });
    const db = sharedPeDb(host.dbPath).raw;
    const alternative = {
      id: String(db.prepare("SELECT key FROM kv WHERE ns='alternative'").get()!.key),
      revision: 0,
    };
    const build = (extra: object) =>
      host!.http(
        "/pe/do",
        {
          key: "op:placement.build.apply",
          target: { kind: "document", key: DOC },
          input: { rehearsalRunId, action: "convert", ...extra },
          id: crypto.randomUUID(),
        },
        human,
      );
    const accepted = await build({});
    expect(accepted.json, accepted.text).toMatchObject({
      kind: "executed",
      result: { receipt: { state: "succeeded", result: { rehearsalRunId, state: "converted" } } },
    });
    expect(issued).toEqual([
      {
        action: "convert",
        mode: "manual",
        level: "Level 9",
        expectedGeneration: converted(DOC).generation,
        expectedDraftDigest: "checked",
        expectedDocumentKey: DOC,
      },
    ]);
    for (const extra of [{ level: "Level 1" }, { action: "solve" }, { expectedTerminalIds: [1] }]) {
      const refused = await build(extra);
      expect(refused.text).toContain("build.rehearsed-design");
    }
    // Even identical native evidence cannot rebind the same run to a different placement.
    const replay = (level: string) =>
      host!.http(
        "/call",
        {
          key: "rehearsal.run",
          request: {
            run: rehearsalRunId,
            alternative,
            kind: "placement-commit",
            placement: { level },
          },
        },
        human,
        { document: DOC },
      );
    const identical = await replay("Level 9");
    expect(identical.status, identical.text).toBe(200);
    expect(identical.text).not.toContain("Level 9");
    expect((await replay("Level 2")).text).toContain("rehearsal.conflict");
    const mutate = db.prepare(
      "UPDATE kv SET value=json_set(value, ?, ?) WHERE ns='rehearsal_run' AND key=?",
    );
    mutate.run("$.recipeSha256", "b".repeat(64), rehearsalRunId);
    expect((await build({})).text).toContain("rehearsal.recipe-unknown");
    mutate.run("$.recipeSha256", "a".repeat(64), rehearsalRunId);
    mutate.run("$.placement", null, rehearsalRunId);
    expect((await build({})).text).toContain("rehearsal.recipe-unknown");
    mutate.run("$.run", crypto.randomUUID(), rehearsalRunId);
    expect((await build({})).text).toContain("rehearsal.unknown");
    expect(issued).toHaveLength(1);
  } finally {
    await host?.close();
    retireContext(human);
    rmSync(stateRoot, { recursive: true, force: true });
  }
}, 60000);
