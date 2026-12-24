import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { writeFileSync } from "node:fs";
import { expect, test } from "vite-plus/test";
import { mintContext } from "../src/page-identity.ts";
import { bootHost, DOC_KEY, jsonReply } from "./action-host.ts";
import { settle } from "./effect-test.ts";

const READ = "revit.context.summary";
const large = {
  document: { title: "Tower", isFamilyDocument: false },
  rows: Array.from({ length: 40_000 }, (_, i) => ({ id: i, name: `Circuit ${i}`, load: i * 1.5 })),
};

test("a Page's native read goes through the read door, carries its opening, refuses a write and replays at a History point after the model reopens", async () => {
  let asked = 0;
  const host = await bootHost({
    exchange: (_session, request) => {
      const { requestId, key } = JSON.parse(request.body ?? "{}");
      if (key === READ) asked++;
      return jsonReply({ requestId, key, verdict: "ok", result: key === READ ? large : {} });
    },
  });
  try {
    const headers = {
      "content-type": "application/json",
      [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
      [HOST_CONTEXT_HEADER]: reveal(mintContext({ kind: "human", via: "local" })),
    };
    const post = (path: string, body: unknown, extra: Record<string, string> = {}) =>
      fetch(host.baseUrl + path, {
        method: "POST",
        headers: { ...headers, ...extra },
        body: JSON.stringify(body),
      });
    const read = (extra?: Record<string, string>, key = READ) =>
      post(
        "/pe/reads/value",
        { read: "operation", args: { key, request: {}, document: DOC_KEY } },
        extra,
      );
    const timed = async (run: () => Promise<Response>) => {
      const started = performance.now();
      const response = await run();
      const bytes = (await response.clone().arrayBuffer()).byteLength;
      return { response, bytes, ms: Math.round(performance.now() - started) };
    };

    const before = await timed(() =>
      post(
        "/call",
        { key: READ, request: {} },
        { "x-pe-document-key": encodeURIComponent(DOC_KEY) },
      ),
    );
    expect(before.response.status, await before.response.clone().text()).toBe(200);
    const after = await timed(() => read());
    expect(after.response.status, await after.response.clone().text()).toBe(200);
    if (process.env.PE_READ_MEASURE)
      writeFileSync(
        process.env.PE_READ_MEASURE,
        `operation.call ${before.bytes} bytes in ${before.ms} ms; reads.value ${after.bytes} bytes in ${after.ms} ms\n`,
        { flag: "a" },
      );
    const live = await after.response.json();
    expect(live.value).toEqual(large);
    expect(decodeURIComponent(after.response.headers.get("x-pe-resolved-document-key")!)).toBe(
      DOC_KEY,
    );
    const fence = after.response.headers.get("x-pe-resolved-fence")!;
    expect(JSON.parse(decodeURIComponent(fence))).toEqual(host.currentFence());
    expect((await read({ "x-pe-document-fence": fence })).status).toBe(200);

    const write = await read(undefined, "scripting.execute");
    expect(write.status).toBe(409);
    expect(await write.text()).toMatch(/raw mutation dispatch is retired/);

    const point = await settle(host.history.record(DOC_KEY, { kind: "captured" }));
    await host.closeDocuments();
    const reopened = await host.reopenDocument("open-again", 2);
    const stale = await read({ "x-pe-document-fence": fence });
    expect(stale.status).toBe(409);
    expect(await stale.text()).toMatch(/opening changed/);
    const fresh = await read();
    expect(JSON.parse(decodeURIComponent(fresh.headers.get("x-pe-resolved-fence")!))).toEqual(
      reopened,
    );

    const askedLive = asked;
    const replay = await read({ "x-pe-history-point": point.id });
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect((await replay.json()).value).toEqual(large);
    expect(asked).toBe(askedLive);
  } finally {
    await host.close();
  }
}, 60_000);
