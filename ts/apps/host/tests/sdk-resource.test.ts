import { readingRequestSchema } from "@pe/host-contracts/agent";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { readResource } from "../src/reads/desktop-reads.ts";
import { settle } from "./effect-test.ts";

const recents = { result: { recents: [{ title: "Riverside plant" }] } };
const sources = {
  fleet: { roster: Effect.succeed({ sessions: ["the Revit roster"] }) },
  recents: Effect.succeed(recents),
} as unknown as Parameters<typeof readResource>[1];
const read = (request: object) =>
  settle(
    readResource(readingRequestSchema.parse({ kind: "sdk", ...request }), sources) as Effect.Effect<
      unknown,
      unknown
    >,
  );

test("recent models come from the recents reader", async () => {
  expect(await read({ read: "recents" })).toEqual(recents);
});

test.each(["sessions", "doctor", "documents", "dialogs", "logs", "ops"])(
  "an SDK reading the page does not serve is refused by name: %s",
  async (name) => {
    await expect(read({ read: name, session: { pid: 4242 } })).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining(`'${name}'`),
    });
  },
);
