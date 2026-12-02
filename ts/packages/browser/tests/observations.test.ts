import { PassThrough } from "node:stream";
import { expect, test } from "vite-plus/test";
import type { ObservationRecord } from "../src/browser.ts";
import { connectCdp } from "../src/cdp.ts";
import { keeperObservations } from "../src/observations.ts";

test.each(["CDP pipe EOF", "attached guardian notification"])(
  "an armed observer reports an unknown result after %s",
  async (failure) => {
    const readable = new PassThrough();
    const writable = new PassThrough();
    const socket = new PassThrough();
    const cdp = await connectCdp({ readable, writable });
    const records: ObservationRecord[] = [];
    socket.on("data", (chunk) => records.push(JSON.parse(String(chunk)).record));
    writable.on("data", (chunk) => {
      const { id, method, sessionId } = JSON.parse(String(chunk).slice(0, -1));
      const result = method === "Target.attachToTarget" ? { sessionId: "cdp-observer" } : {};
      readable.write(JSON.stringify({ id, result, sessionId }) + "\0");
    });
    try {
      const observations = keeperObservations(cdp);
      await observations.start(
        socket,
        { observationId: "observer", targetId: "target", methods: ["Runtime"] },
        new AbortController().signal,
      );
      const ended = new Promise<void>((resolve) => socket.once("data", () => resolve()));
      if (failure === "CDP pipe EOF") readable.end();
      else readable.write(JSON.stringify({ method: "PeBrowser.connectionLost" }) + "\0");
      await ended;
      expect(records).toEqual([
        { kind: "ready", targetId: "target" },
        { kind: "end", targetId: "target", reason: "connection-lost", outcome: "unknown" },
      ]);
    } finally {
      await cdp.close();
      socket.destroy();
    }
  },
);
