import { Effect } from "effect";
import { Refused } from "@pe/host-core";

export const readPromise = <A>(read: () => Promise<A>) =>
  Effect.tryPromise({
    try: read,
    catch: (error) =>
      error instanceof Refused
        ? error
        : new Refused({
            next: { kind: "internal" },
            problem: "read.failed",
            status: 500,
            message: error instanceof Error ? error.message : String(error),
          }),
  });
