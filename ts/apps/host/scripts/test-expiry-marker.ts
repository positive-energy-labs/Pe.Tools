// Read the C# writer's marker after two expiries across a writer restart.
import assert from "node:assert/strict";
import { readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { readExpiry } from "../src/session-inventory.ts";

const folder = process.argv[2]!;
const first = process.argv[3]!;
const second = process.argv[4]!;
async function read() {
  const file = await open(join(folder, "expired"), "r");
  try {
    return await readExpiry(file, readdirSync(folder, { withFileTypes: true }));
  } finally {
    await file.close();
  }
}
assert.deepEqual(await read(), { count: 2, ids: [second, first] });
// Restore the just-expired name outside the newest 1,024 as at the publish/delete boundary.
const name = join(folder, `0000000000000000001-${second}.json`);
writeFileSync(name, "", { flag: "wx" });
try {
  assert.equal(await read(), undefined);
} finally {
  unlinkSync(name);
}
