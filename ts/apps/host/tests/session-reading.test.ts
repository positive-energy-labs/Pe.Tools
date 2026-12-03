import { LaneId } from "@pe/agent-contracts/pea-session";
import { ItemRef, SessionRef, type SessionView } from "@pe/agent-contracts/pea-session";
import { readingFrameSchema, type ReadingRequest } from "@pe/agent-contracts";
import { resourceResponse } from "@pe/runtime/resource-stream";
import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { observeEngine, readSessionItems } from "../src/engine/host.ts";
import type { SessionEnginePort } from "../src/engine/background.ts";

test("the transcript sends ordered updates and opens long chats within the frame limit", async () => {
  const session = SessionRef.make("session");
  const entry = (ref: string, text: string = ref) => ({
    kind: "notice" as const,
    ref: ItemRef.make(ref),
    text,
  });
  const snapshot: SessionView = {
    ref: session,
    title: "Transcript",
    environment: "fixture-env",
    lineage: { root: session },
    model: {
      lane: { kind: "legacy", id: LaneId.make("codex"), engine: "codex" },
      model: "fixture",
    },
    runs: [],
    delivery: { busy: false },
    items: [entry("initial")],
    children: [],
    background: [],
    queued: [],
  };
  const request = { kind: "agent-session", session } satisfies ReadingRequest;
  const url = new URL("http://host/pe/resources");
  url.searchParams.set("keys", JSON.stringify([request]));
  const unrequested = (): never => {
    throw Error("Unexpected non-session reading");
  };
  const reader = (observeSession: SessionEnginePort["observeSession"]) =>
    resourceResponse(
      new Request(url),
      (request, publish) =>
        observeEngine(
          {
            observeSession,
            observeRoster: unrequested,
            observeLanes: unrequested,
            observeCommands: unrequested,
          },
          request,
          publish,
        ) ?? (() => {}),
    ).body!.getReader();
  const read = async (stream: ReturnType<typeof reader>) => {
    const next = await stream.read();
    return readingFrameSchema.parse(
      JSON.parse(new TextDecoder().decode(next.value).split("data: ")[1]!),
    );
  };
  const live = reader((_id, emit) => {
    emit({ snapshot });
    emit({ kind: "item", ordinal: 1, item: entry("one") });
    emit({ kind: "item", ordinal: 2, item: entry("two") });
    return () => {};
  });
  try {
    const initial = await read(live);
    expect.soft(initial).toMatchObject({ kind: "snapshot", value: { items: [entry("initial")] } });
    if (initial.kind === "snapshot") {
      expect(await read(live)).toMatchObject({ kind: "event", value: { item: entry("one") } });
      expect(await read(live)).toMatchObject({ kind: "event", value: { item: entry("two") } });
    }
  } finally {
    await live.cancel();
  }

  const backedUp = reader((_id, emit) => {
    emit({ snapshot });
    for (let ordinal = 1; ordinal <= 18; ordinal++)
      emit({ kind: "item", ordinal, item: entry(`new-${ordinal}`) });
    return () => {};
  });
  try {
    expect.soft((await read(backedUp)).kind).toBe("gap");
  } finally {
    await backedUp.cancel();
  }

  const items = [entry("early", "\u{1F6A7}".repeat(550_000)), entry("latest")];
  const large = reader((_id, emit) => {
    emit({ snapshot: { ...snapshot, items } });
    return () => {};
  });
  try {
    const reopened = await read(large);
    expect(reopened.kind).toBe("snapshot");
    if (reopened.kind !== "snapshot") throw Error("The long transcript did not reopen");
    const value = z
      .object({ items: z.array(z.object({ ref: z.string() })), olderItems: z.number() })
      .parse(reopened.value);
    expect(value.items.map(({ ref }) => ref)).toEqual(["latest"]);
    expect(value.olderItems).toBe(1);
    const older = readSessionItems({ ...snapshot, items }, "latest");
    expect(older.olderItems).toBe(0);
    expect(older.items.map(({ ref }) => ref)).toEqual(["early"]);
    expect(older.items[0]).toBeDefined();
    expect(older.items[0]?.kind === "notice" && older.items[0].text.length).toBe(1_100_000);
  } finally {
    await large.cancel();
  }
});
