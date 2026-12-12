import { homeKind } from "@pe/host-contracts/node/kinds";
import type { HomeTier } from "@pe/host-core";
import { desktopHomeId } from "@pe/host-internal/home-files";
import { z } from "zod";

/** Any file in a home, by its path segments under the home root. */
export const homeFileKind = homeKind({
  schema: z.unknown(),
  place: (_parts: readonly string[]) => "Home file",
  segments: (parts: readonly string[]) => parts,
});

/** Logical opaque `homeId` for `(tier, root)`, matching `DesktopContentStore`. */
export const homeIdOf = (tier: HomeTier, root: string) => desktopHomeId(tier, root);
