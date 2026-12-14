import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shellRunsSchema } from "@pe/host-contracts/agent";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { expect, test } from "vite-plus/test";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { openShellState } from "../src/places.ts";

/**
 * Pea's open names its conversation (`show`): the host publishes that conversation's newest open
 * in Runs, so the window showing it follows (`frame/t3-embed.tsx`), and a re-open of the same
 * Place still moves it. An open without a conversation publishes nothing.
 */
test("each Pea open is published once for its own conversation", async () => {
  const shell = openShellState(stateTree(await mkdtemp(join(tmpdir(), "pe-shell-shown-"))));
  const open = (thread?: string) =>
    shell.answer({
      kind: "open-place",
      reads: {},
      requestId: randomUUID(),
      ...shell.issuePlaceTicket(),
      destination: {
        route: "fans",
        document: null,
        work: null,
        ...(thread && { show: { thread } }),
      },
    });
  const shown = () => {
    const runs = shell.read().Runs.outcome;
    if (runs.kind !== "success") throw Error(runs.error);
    return shellRunsSchema.parse(runs.value).delivery.shown;
  };

  const typed = await open();
  expect(typed.kind).toBe("place-saved");
  expect(shown()).toEqual({});

  const first = await open("thread-a");
  const second = await open("thread-a");
  const other = await open("thread-b");
  if (first.kind !== "place-saved" || second.kind !== "place-saved" || other.kind !== "place-saved")
    throw Error("an open was refused");
  expect(shown()).toEqual({
    "thread-a": { place: second.place.id, n: 2 },
    "thread-b": { place: other.place.id, n: 3 },
  });
  expect(shell.shownFor("thread-a")).toBe(second.place.id);
  expect(shell.shownFor("thread-c")).toBeUndefined();
});
