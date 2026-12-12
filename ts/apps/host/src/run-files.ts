import { stateKind } from "@pe/host-contracts/node/kinds";
import { z } from "zod";

/** Native evidence and host output share this tree and preserve prior bytes on replacement. */
export const runFileKind = stateKind({
  schema: z.string(),
  parse: (text) => text,
  place: (_run: string, _parts: readonly string[]) => "Run output",
  segments: (run: string, parts: readonly string[]) => [run, ...parts],
});
