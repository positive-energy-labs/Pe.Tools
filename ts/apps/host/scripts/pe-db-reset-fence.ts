import { statSync } from "node:fs";
import { resetPeDbDiscardFenceOffline } from "@pe/host-internal/sqlite";

const [path, confirm, ...extra] = process.argv.slice(2);
if (!path || confirm !== "--accept-discard" || extra.length)
  throw Error("With the host stopped, run pe-db-reset-fence.ts <path-to-pe.db> --accept-discard");
if (!statSync(path).isFile()) throw Error("The replacement pe.db must exist before reset");
const { discardedAt } = resetPeDbDiscardFenceOffline(path);
console.log(
  `Command admission reopened. Commands admitted before ${discardedAt} cannot be resent.`,
);
