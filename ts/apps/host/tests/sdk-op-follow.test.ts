import { expect, test } from "vite-plus/test";
import { createServer } from "node:http";
import { Deferred, Effect } from "effect";
import { BridgeWireCodes } from "@pe/host-contracts/pe-revit-contract";
import {
  followSdkOp,
  sdkNotDispatched,
  type SdkOpAvailability,
} from "../src/sdk-bridge-transport.ts";
import { settle } from "./effect-test.ts";

/**
 * The SDK bridge (beta.242 `DocRoutes.Post`/`Get`) refuses a request id that cannot name a receipt
 * file before it reads the body's key, so its frame echoes the id but carries the route (`/op/run`) or
 * an empty key. Live, the host polled that refusal every 250 ms forever and wedged the Revit queue.
 */
test("an SDK refusal of an unusable request id settles the op as never dispatched", async () => {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      seen.push(`${request.method} ${request.url}`);
      const requestId =
        request.method === "POST"
          ? (JSON.parse(Buffer.concat(chunks).toString()) as { requestId: string }).requestId
          : decodeURIComponent(request.url!.split("/").at(-1)!);
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          requestId,
          key: request.method === "POST" ? "/op/run" : "",
          verdict: "refused",
          code: BridgeWireCodes.RequestIdUnusable,
          detail: "requestId must be a file-name-safe value",
          durable: false,
        }),
      );
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Expected a loopback port");
    const requestId = "3f84454f-5a9e-4e0b-a610-bcff43b944bd:prepare:dbd08df969959b00";
    const key = "revit.catalog.loaded-families";
    const { frame, availability } = await settle(
      Effect.gen(function* () {
        const available = yield* Deferred.make<SdkOpAvailability>();
        const { frame } = yield* followSdkOp(
          { port: address.port, token: "t" },
          requestId,
          key,
          JSON.stringify({ requestId, key, body: {} }),
          available,
          () => Effect.die("an unusable id is not an unsettled native attempt"),
        ).pipe(Effect.timeout("5 seconds"));
        return { frame, availability: yield* Deferred.await(available) };
      }),
    );
    expect(frame).toMatchObject({
      requestId,
      key,
      verdict: "refused",
      code: BridgeWireCodes.RequestIdUnusable,
    });
    expect(sdkNotDispatched(frame)).toBe(true);
    expect(availability).toBe("not-sent");
    // One POST answers it: no re-post and no polling of a receipt that can never exist.
    expect(seen).toEqual(["POST /op/run"]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
