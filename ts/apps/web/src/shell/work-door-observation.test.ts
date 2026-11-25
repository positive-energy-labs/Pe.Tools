import { expect, test, vi } from "vite-plus/test";
import { observeJournalResult, observeWorkWrite, settleWork } from "./work-door-observation";

test.each(["throw", "reject", "hang"] as const)(
  "Work delivers a refusal and ends after %s",
  async (mode) => {
    vi.useFakeTimers();
    try {
      const producer = Promise.withResolvers<never>();
      const observation = observeWorkWrite(() => {
        if (mode === "throw") throw Error("sync failure");
        if (mode === "reject") return Promise.reject(Error("async failure"));
        return producer.promise;
      });
      const detached = vi.fn();
      const stop = observation.subscribe(detached, vi.fn());
      stop();
      const deliver = vi.fn();
      const end = vi.fn();
      observation.subscribe(deliver, end);
      const settled = settleWork(observation);
      await vi.advanceTimersByTimeAsync(30_000);
      const refusal = await settled;
      expect(refusal).toMatchObject({
        kind: "refused",
        refusal: { error: expect.stringMatching(/sync failure|async failure|outcome is unknown/) },
      });
      expect(deliver.mock.calls).toEqual([[{ kind: "pending" }], [refusal]]);
      expect(end).toHaveBeenCalledOnce();
      expect(detached).toHaveBeenCalledExactlyOnceWith({ kind: "pending" });
      const replay = vi.fn();
      const replayEnd = vi.fn();
      observation.subscribe(replay, replayEnd);
      expect(replay).toHaveBeenCalledExactlyOnceWith(refusal);
      expect(replayEnd).toHaveBeenCalledOnce();
      if (mode === "hang") {
        producer.reject(Error("late producer rejection"));
        await Promise.resolve();
        expect(deliver).toHaveBeenCalledTimes(2);
        expect(end).toHaveBeenCalledOnce();
      }
    } finally {
      vi.useRealTimers();
    }
  },
);

test("a journal receipt can arrive after 30 seconds", async () => {
  vi.useFakeTimers();
  try {
    const receipt = { kind: "accepted-native", outcome: "committed", receiptId: "plan" } as const;
    const host = Promise.withResolvers<typeof receipt>();
    const observation = observeJournalResult(() => host.promise);
    const deliver = vi.fn();
    observation.subscribe(deliver, vi.fn());
    await vi.advanceTimersByTimeAsync(31_000);
    expect(deliver.mock.calls).toEqual([[{ kind: "pending" }]]);
    host.resolve(receipt);
    expect(await observation.result).toEqual(receipt);
    expect(deliver.mock.calls).toEqual([[{ kind: "pending" }], [receipt]]);
  } finally {
    vi.useRealTimers();
  }
});
