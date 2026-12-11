import { isAbsolute, relative, sep } from "node:path";
import type { HomeWriteRow } from "@pe/host-contracts/agent";
import { homeKind, writeHome, type HomeWrite, type StoredFile } from "@pe/host-contracts/kinds";
import { peDbSchema } from "@pe/host-internal/sqlite";
import { z } from "zod";
import { hostPeDb, hostState } from "./host-ownership.ts";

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
 * `expectedSha256` check, the temp file, the `home_write` row in `pe.db`, the atomic rename, all
 * in one transaction, so a refused or failed record publishes nothing. The caller emits its fact
 * once this returns ok.
 */
export function applyHomeFile(
  file: StoredFile<unknown, "home">,
  bytes: Uint8Array | string,
  expectedSha256: string | null,
  apply: HomeApply,
): HomeWrite {
  return hostPeDb().transaction("home-write", (tx) =>
    writeHome(file, bytes, expectedSha256, ({ sha256, priorSha256 }) => {
      const row: HomeWriteRow = {
        kind: "home-write",
        ...apply,
        path: file.path,
        sha256,
        priorSha256,
      };
      tx.insert(peDbSchema.homeWrite)
        .values({
          path: row.path,
          home: row.home,
          owner: row.owner,
          sha256,
          priorSha256,
          rowJson: JSON.stringify(row),
        })
        .run();
    }),
  );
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
