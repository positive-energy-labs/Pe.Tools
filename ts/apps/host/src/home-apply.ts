import { isAbsolute, relative, sep } from "node:path";
import type { HomeWriteRow } from "@pe/host-contracts/agent";
import {
  homeKind,
  writeHome,
  type StagedHomeWrite,
  type StoredFile,
} from "@pe/host-contracts/node/kinds";
import type { HomeWrite } from "@pe/host-contracts/storage-types";
import { eq } from "drizzle-orm";
import { peDbSchema } from "@pe/host-internal/sqlite";
import { z } from "zod";
import { hostPeDb, hostState } from "./host-ownership.ts";

const { homeWrite } = peDbSchema;

/** Any file in a home, by its path segments under the home root. */
export const homeFileKind = homeKind({
  schema: z.unknown(),
  place: (_parts: readonly string[]) => "Home file",
  segments: (parts: readonly string[]) => parts,
});

/** What the caller says about a home write; the door fills in the path and both hashes. */
export type HomeApply = Omit<HomeWriteRow, "kind" | "path" | "sha256" | "priorSha256">;

/**
 * apply(file) (ADR 0071 Seam 3), the one door for Settings and Pod member saves: the
 * `expectedSha256` check, the temp file, then the `home_write` row committed in its own short
 * `pe.db` transaction, then the atomic rename. The row is durable before the file publishes, and no
 * SQLite write lock is held across disk I/O. A refused or failed record publishes nothing; a rename
 * that fails after the record retracts that row. The caller emits its fact once this returns ok.
 */
export function applyHomeFile(
  file: StoredFile<unknown, "home">,
  bytes: Uint8Array | string,
  expectedSha256: string | null,
  apply: HomeApply,
): HomeWrite {
  const db = hostPeDb();
  return publishRecorded(
    file,
    bytes,
    expectedSha256,
    ({ sha256, priorSha256 }) => {
      const row: HomeWriteRow = {
        kind: "home-write",
        ...apply,
        path: file.path,
        sha256,
        priorSha256,
      };
      return db.transaction("home-write", (tx) =>
        tx
          .insert(homeWrite)
          .values({
            path: row.path,
            home: row.home,
            owner: row.owner,
            sha256,
            priorSha256,
            rowJson: JSON.stringify(row),
          })
          .returning({ seq: homeWrite.seq })
          .get(),
      ).seq;
    },
    (seq) =>
      db.transaction("home-write-retract", (tx) =>
        tx.delete(homeWrite).where(eq(homeWrite.seq, seq)).run(),
      ),
  );
}

/**
 * `writeHome` with its record committed in the `staged` hook, before the rename and outside any
 * transaction around the disk I/O. `staged` throws only before the file moves (nothing publishes);
 * once it returned, a later throw is the rename failing, so `retract` takes the record back.
 */
export function publishRecorded<R>(
  file: StoredFile<unknown, "home">,
  bytes: Uint8Array | string,
  expectedSha256: string | null,
  record: (write: StagedHomeWrite) => R,
  retract: (recorded: R) => void,
): HomeWrite {
  const recorded: R[] = [];
  try {
    return writeHome(file, bytes, expectedSha256, (write) => void recorded.push(record(write)));
  } catch (error) {
    recorded.forEach(retract);
    throw error;
  }
}

/** The file a saved row names, rebuilt under its home; null when its path left that home. */
export function homeWriteFile(row: HomeWriteRow): StoredFile<unknown, "home"> | null {
  const under = relative(row.home, row.path);
  if (!under || isAbsolute(under) || under.split(sep)[0] === "..") return null;
  const file = homeFileKind.in(
    hostState().home({ root: row.home, tier: row.tier }),
    under.split(sep),
  );
  return file.path === row.path ? file : null;
}
