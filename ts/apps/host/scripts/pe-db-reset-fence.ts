/**
 * Offline operator recovery. Shut down the host that owns the database before running:
 *   node --import jiti/register apps/host/scripts/pe-db-reset-fence.ts <path-to-pe.db> --accept-discard
 */
import { statSync } from "node:fs";
import { openPeDb } from "@pe/host-internal/sqlite";

const [path, confirm, ...extra] = process.argv.slice(2);
if (!path || confirm !== "--accept-discard" || extra.length)
  throw Error("With the host stopped, run pe-db-reset-fence.ts <path-to-pe.db> --accept-discard");
if (!statSync(path).isFile()) throw Error("The replacement pe.db must exist before reset");
const db = openPeDb(path);
try {
  const admission = db.admission();
  if (admission.open) throw Error("This database already admits commands");
  db.resetDiscardFence();
  console.log(
    `Command admission reopened. Commands admitted before ${db.discardedAt()} cannot be resent.`,
  );
} finally {
  db.close();
}
