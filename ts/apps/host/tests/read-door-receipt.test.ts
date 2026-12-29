import {
  documentKeySchema,
  receiptBodySchema,
  type DocumentActTarget,
} from "@pe/host-contracts/agent";
import { RequestIdentity, type ReadDoor, type RequestIdentityValue } from "@pe/host-core";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { serveReadDoorValue } from "../src/reads/door.ts";
import { settle } from "./effect-test.ts";

test("serveReadDoorValue strips engineCallId from caller.run before recording document-read receipt", async () => {
  const docTarget: DocumentActTarget = {
    key: documentKeySchema.parse("file:0123456789abcdef01234567"),
    fence: {
      incarnationId: "inc-1",
      openId: "open-1",
      keyEpoch: 0,
    },
  };
  const readDoor: ReadDoor["Service"] = {
    value: () =>
      Effect.succeed({
        value: { fans: [] },
        seq: 1,
        deps: [],
        ranOn: { kind: "live", capturing: false, document: docTarget },
        evaluation: "eval-1",
      }),
    nested: () => Effect.die("unused"),
  };
  const peaIdentity: RequestIdentityValue = {
    requestId: "req-pea-engine-call",
    readOnly: false,
    caller: {
      kind: "pea",
      context: "ctx-1",
      thread: "thread-1",
      run: {
        thread: "thread-1",
        turn: "turn-1",
        attempt: "attempt-1",
        engineCallId: "toolu_01ABC",
      },
    },
  };

  const recorded: Array<{ target: DocumentActTarget; run: unknown; requestId: string }> = [];
  const answer = await settle(
    serveReadDoorValue(
      readDoor,
      undefined,
      { read: "fans.roster", args: {} },
      undefined,
      ({ target, run, requestId }) =>
        Effect.sync(() => {
          receiptBodySchema.parse({ kind: "document-read", target, run });
          recorded.push({ target, run, requestId });
        }),
    ).pipe(Effect.provideService(RequestIdentity, peaIdentity)),
  );

  expect(answer.evaluation).toBe("eval-1");
  expect(recorded).toEqual([
    {
      target: docTarget,
      run: { thread: "thread-1", turn: "turn-1", attempt: "attempt-1" },
      requestId: "req-pea-engine-call",
    },
  ]);
});
