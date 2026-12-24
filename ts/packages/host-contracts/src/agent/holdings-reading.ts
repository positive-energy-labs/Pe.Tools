import { z } from "zod";
import type { HeldElement, ProcessIdentity } from "../sdk-contract.ts";
import { documentKeySchema, type DocumentKey } from "./document-key.ts";
import type { machineLegSchema } from "./machine.ts";
import type { SdkSessionSelection } from "./sdk-session.ts";

export const holdingsReadingSchema = z.strictObject({
  kind: z.literal("sdk"),
  read: z.literal("holdings"),
  section: z.enum(["elements", "worksets"]).default("elements"),
  key: documentKeySchema,
  limit: z.number().int().min(1).max(100).default(50),
  cursor: z.string().max(300).optional(),
});

export type HoldingsReadingResult =
  | { state: "refused"; code: string; detail: string }
  | {
      state: "ok";
      process: ProcessIdentity;
      session: SdkSessionSelection;
      key: DocumentKey;
      title: string;
      observedAtUtc: string;
      leg: z.infer<typeof machineLegSchema>;
      source: string;
      digest: string;
      empty: boolean;
      savedNotSynced: boolean | null;
      unsaved: boolean;
      workshared: boolean;
      section: "elements" | "worksets";
      total: number;
      elementCount: number;
      changedCount: number;
      changeUnknownCount: number;
      worksetCount: number;
      offset: number;
      rows: readonly HeldElement[] | readonly string[];
      nextCursor: string | null;
    };
