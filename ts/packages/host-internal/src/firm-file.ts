import { z } from "zod";
export const firmOwner = z.string().regex(/^[a-z0-9][a-z0-9.-]*$/i);
export type FirmValue<T> =
  | {
      firm: T;
      path: string;
      present: boolean;
      error?: string;
    }
  | { refused: "no-shared-root" };
