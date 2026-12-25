import {
  decisionKey,
  decisionSetIdSchema,
  decisionSubject,
  personKeySchema,
  type DecisionDraft,
} from "@pe/host-contracts/agent";
import { uniqueIdSchema } from "@pe/host-contracts/agent/subject-ref";
import { Effect, Exit, Layer } from "effect";
import { describe, expect } from "vite-plus/test";
import { citeDocument, recordDecision, type DecisionPlace } from "../src/decisions/index.ts";
import { ContentError, ContentStore } from "../src/ports.ts";
import { effectTest } from "./effect-test.ts";
import { createInMemoryTestLayer } from "./in-memory-layer.ts";

const place: DecisionPlace = {
  homeId: "project-home",
  set: decisionSetIdSchema.parse("0123456789abcdef0123456789abcdef"),
  label: "Projects/Example",
  rootChars: 40,
};

const draft: DecisionDraft = {
  kind: "value",
  key: decisionKey({
    product: "rooms",
    cell: "cfm",
    subject: decisionSubject({
      keyKind: "UniqueId",
      key: uniqueIdSchema.parse("11111111-2222-3333-4444-555555555555-0000abcd"),
    }),
  }),
  label: "Supply airflow",
  value: 420,
  unit: "CFM",
  proposedBy: { kind: "person", key: personKeySchema.parse("engineer@example.com") },
  why: "Basis of design",
  citations: [
    {
      label: "420 CFM",
      sha256: "a".repeat(64),
      mediaType: "text/plain",
    },
  ],
};

const readOnlyContentStore = (base: ContentStore["Service"]) =>
  Layer.succeed(
    ContentStore,
    ContentStore.of({
      ...base,
      stores: (under) => Effect.succeed({ target: under, folders: [] }),
      write: () =>
        Effect.fail(
          new ContentError({
            op: "write",
            code: "denied",
            cause: Object.assign(new Error("permission denied"), { code: "EACCES" }),
          }),
        ),
    }),
  );

describe("decisions write errors", () => {
  effectTest(
    "recordDecision and citeDocument report write failure without claiming reads failed",
    () =>
      Effect.gen(function* () {
        const host = createInMemoryTestLayer({ serviceName: "decisions-write-error" });
        const baseStore = yield* ContentStore.pipe(Effect.provide(host.layer));
        const layer = Layer.merge(host.layer, readOnlyContentStore(baseStore));

        const recordExit = yield* Effect.exit(
          recordDecision(place, draft, personKeySchema.parse("engineer@example.com"), []).pipe(
            Effect.provide(layer),
          ),
        );
        expect(Exit.isFailure(recordExit)).toBe(true);
        if (Exit.isFailure(recordExit)) {
          const message = String(recordExit.cause);
          expect(message).toContain("(denied, EACCES)");
          expect(message).toContain(place.label);
          expect(message).not.toContain("cannot say what has been decided");
        }

        const citeExit = yield* Effect.exit(
          citeDocument(place, new TextEncoder().encode("420 CFM")).pipe(Effect.provide(layer)),
        );
        expect(Exit.isFailure(citeExit)).toBe(true);
        if (Exit.isFailure(citeExit)) {
          const message = String(citeExit.cause);
          expect(message).toContain("(denied, EACCES)");
          expect(message).toContain(place.label);
          expect(message).not.toContain("cannot say what has been decided");
        }
      }),
  );
});
