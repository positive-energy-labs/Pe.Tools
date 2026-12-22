import { z } from "zod";
/** A firm owner names one file under the firm root; no separators, so no path escapes it. */
export const firmOwner = z.string().regex(/^[a-z0-9][a-z0-9.-]*$/i);
/** The decoded layer, or the refusal: a reader that runs anyway runs on its named seed and says so. */
export type FirmValue<T> =
  | {
      firm: T;
      path: string;
      /** False when the seed stands in; `error` says why when the file exists and was not used. */
      present: boolean;
      error?: string;
    }
  | { refused: "no-shared-root" };
