import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vite-plus/test";
import { converted } from "../../../packages/host-core/tests/j11-fixtures.ts";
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
        if (key !== "placement.build") return null;
        issued.push(body);
        return converted(DOC);
      },
    });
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
    expect(issued).toHaveLength(1);
  } finally {
    await host?.close();
    retireContext(human);
    rmSync(stateRoot, { recursive: true, force: true });
  }
}, 60000);
