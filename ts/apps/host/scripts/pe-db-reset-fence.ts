/**
 * Offline operator recovery. Shut down the host that owns the database before running:
 *   node --import jiti/register apps/host/scripts/pe-db-reset-fence.ts <path-to-pe.db> --accept-discard
 */
import { statSync } from "node:fs";
import { resetPeDbDiscardFenceOffline } from "@pe/host-internal/sqlite";

const [path, confirm, ...extra] = process.argv.slice(2);
if (!path || confirm !== "--accept-discard" || extra.length)
  throw Error("With the host stopped, run pe-db-reset-fence.ts <path-to-pe.db> --accept-discard");
if (!statSync(path).isFile()) throw Error("The replacement pe.db must exist before reset");
const { discardedAt } = resetPeDbDiscardFenceOffline(path);
console.log(
  `Command admission reopened (discard recorded ${discardedAt}). New submissions run; a resend ` +
    "whose record survived replays it; a resend with no surviving record is refused, because " +
    "the host cannot tell whether it ran. Check such an action's result before submitting anew.",
);
