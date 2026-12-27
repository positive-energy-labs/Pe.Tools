import { feedDep } from "@pe/host-contracts/agent";
import { describe, expect, test } from "vite-plus/test";
import { FeedClient } from "./feed";
import { onDecisionsMoved } from "./recorded-decisions";

class FakeEventSource {
  private readonly target = new EventTarget();
  onerror: ((event: Event) => unknown) | null = null;

  addEventListener: EventSource["addEventListener"] = (
    type: string,
    listener: EventListenerOrEventListenerObject | ((event: MessageEvent) => unknown),
    options?: boolean | AddEventListenerOptions,
  ) => {
    this.target.addEventListener(type, listener as EventListenerOrEventListenerObject, options);
  };

  close() {}

  emit(type: "ping" | "gap" | "fact", payload: unknown) {
    this.target.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(payload) }));
  }
}

function makeFeed() {
  let current: FakeEventSource | null = null;
  const client = new FeedClient(
    () => {
      current = new FakeEventSource();
      return current;
    },
    () => 0,
  );
  return { client, source: () => current! };
}

describe("I-LIST-1: live SSE invalidation via onDecisionsMoved", () => {
  test("rereads on decisions.record, decisions.seed, matching file facts, and feed gaps, but never on decisions.folders", () => {
    const { client, source } = makeFeed();
    let reads = 0;
    const stop = onDecisionsMoved(() => (reads += 1), "set-a", client);

    source().emit("ping", { seq: 1 });
    expect(reads).toBe(0);

    source().emit("fact", {
      seq: 2,
      event: {
        kind: "command",
        id: "cmd-folders",
        key: "decisions.folders",
        state: "succeeded",
        dep: feedDep.shell,
      },
    });
    expect(reads).toBe(0);

    source().emit("fact", {
      seq: 3,
      event: {
        kind: "command",
        id: "cmd-1",
        key: "decisions.record",
        state: "running",
        dep: feedDep.shell,
      },
    });
    expect(reads).toBe(0);

    source().emit("fact", {
      seq: 4,
      event: {
        kind: "command",
        id: "cmd-1",
        key: "decisions.record",
        state: "succeeded",
        dep: feedDep.shell,
      },
    });
    expect(reads).toBe(1);

    source().emit("fact", {
      seq: 5,
      event: {
        kind: "command",
        id: "cmd-seed",
        key: "decisions.seed",
        state: "succeeded",
        dep: feedDep.shell,
      },
    });
    expect(reads).toBe(2);

    source().emit("fact", {
      seq: 6,
      event: {
        kind: "reading",
        key: "file:proj/.pe/decisions/set-b",
        dep: feedDep.file("proj", ".pe/decisions/set-b"),
      },
    });
    expect(reads).toBe(2);

    source().emit("fact", {
      seq: 7,
      event: {
        kind: "reading",
        key: "file:proj/.pe/decisions/set-a",
        dep: feedDep.file("proj", ".pe/decisions/set-a"),
      },
    });
    expect(reads).toBe(3);

    source().emit("gap", { seq: 10 });
    expect(reads).toBe(4);

    stop();
  });

  test("ignores decisions.folders and matches any set when set is omitted", () => {
    const { client, source } = makeFeed();
    let refreshes = 0;
    const stop = onDecisionsMoved(() => (refreshes += 1), "", client);

    source().emit("ping", { seq: 1 });
    source().emit("fact", {
      seq: 2,
      event: {
        kind: "command",
        id: "cmd-folders",
        key: "decisions.folders",
        state: "succeeded",
        dep: feedDep.shell,
      },
    });
    expect(refreshes).toBe(0);

    source().emit("fact", {
      seq: 3,
      event: {
        kind: "reading",
        key: "file:proj/.pe/decisions",
        dep: feedDep.file("proj", ".pe/decisions"),
      },
    });
    expect(refreshes).toBe(0);

    source().emit("fact", {
      seq: 4,
      event: {
        kind: "reading",
        key: "file:proj/.pe/decisions/set-x",
        dep: feedDep.file("proj", ".pe/decisions/set-x"),
      },
    });
    expect(refreshes).toBe(1);

    stop();
  });
});
