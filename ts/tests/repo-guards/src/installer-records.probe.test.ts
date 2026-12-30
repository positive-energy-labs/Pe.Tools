import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { withReasons } from "../../../scripts/installer-records.ts";

test("a red installer proof names every red phase with its reason and keeps the records", () => {
  const records = mkdtempSync(join(tmpdir(), "installer-records-"));
  const phases = `[{"name":"install","status":"passed","detail":null},{"name":"update","status":"failed","detail":"exited 1618 (line 9)"},{"name":"uninstall","status":"not run","detail":"Needs: update"}]`;
  const proof = `require("fs").writeFileSync("phases.json", "\\uFEFF" + process.argv[1]); process.exit(1)`;
  try {
    expect(() =>
      withReasons(records, () => {
        execFileSync(process.execPath, ["-e", proof, phases], { cwd: records });
      }),
    ).toThrow(
      `Records kept in ${records}\nfailed: update: "exited 1618 (line 9)"\nnot run: uninstall: "Needs: update"`,
    );
    expect(existsSync(join(records, "phases.json"))).toBe(true);
  } finally {
    rmSync(records, { recursive: true });
  }
});
