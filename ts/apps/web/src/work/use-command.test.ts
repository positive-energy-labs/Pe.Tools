import { describe, expect, test } from "vite-plus/test";
import { documentKeySchema } from "@pe/host-contracts/agent";
import { createPeClient } from "@pe/host-contracts/agent/pe-api";
import {
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
} from "@pe/host-contracts/operation-types";
import { submitCommand } from "./use-command";

interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: unknown;
  readonly hasSignal: boolean;
}

function makeClient(responder: (req: RecordedRequest) => Response) {
  const requests: RecordedRequest[] = [];
  const client = createPeClient("", async (url, init) => {
    const req: RecordedRequest = {
      url,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
      hasSignal: init?.signal instanceof AbortSignal,
    };
    requests.push(req);
    return responder(req);
  });
  return { client, requests };
}

const baseReceipt = {
  id: "act-123",
  key: "sheet.apply",
  caller: { kind: "human" as const, via: "local" as const },
  basis: null,
  target: { kind: "host" as const },
  input: {},
  steps: [],
  prepared: { state: "unprepared" as const },
  recovery: [],
  startedAt: "2026-12-14T00:00:00.000Z",
};

const decoyReceipt = {
  ...baseReceipt,
  id: "act-other",
  state: "succeeded" as const,
  result: { ok: false },
};

const succeededReceipt = {
  ...baseReceipt,
  state: "succeeded" as const,
  result: { ok: true },
};

const cancelledReceipt = {
  ...baseReceipt,
  state: "cancelled" as const,
  error: "Stopped by human",
  status: 499,
};

describe("submitCommand via peClient", () => {
  test("sends actions.read query with timeout signal and picks matching receipt past decoys", async () => {
    const { client, requests } = makeClient(() => Response.json([decoyReceipt, succeededReceipt]));
    const answer = await submitCommand(
      {
        id: "call-1",
        key: "action.read",
        target: { kind: "host" },
        input: { id: "act-123" },
      },
      client,
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe("GET");
    expect(requests[0]?.url).toBe("/actions?id=act-123");
    expect(requests[0]?.hasSignal).toBe(true);
    expect(answer).toMatchObject({
      state: "answered",
      result: { id: "act-123", state: "succeeded", result: { ok: true } },
    });
  });

  test("sends action.cancel via peClient and parses receipt", async () => {
    const { client, requests } = makeClient(() => Response.json(cancelledReceipt));
    const answer = await submitCommand(
      {
        id: "call-2",
        key: "action.cancel",
        target: { kind: "host" },
        input: { id: "act-123" },
      },
      client,
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe("POST");
    expect(requests[0]?.url).toBe("/actions/cancel");
    expect(requests[0]?.body).toEqual({ id: "act-123" });
    expect(requests[0]?.hasSignal).toBe(true);
    expect(answer).toMatchObject({
      state: "answered",
      result: { id: "act-123", state: "cancelled" },
    });
  });

  test("preserves encoded document key header, session header, distinct resolved document header (kills Mutant W3), and native decode", async () => {
    const requestedDocKey = documentKeySchema.parse("doc:C:/Projects/Requested Model.rvt");
    const resolvedDocKey = documentKeySchema.parse("doc:C:/Projects/Resolved Model.rvt");
    const { client, requests } = makeClient(
      () =>
        new Response(JSON.stringify({ threadId: "t-1", pointers: [] }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-pe-resolved-document-key": encodeURIComponent(resolvedDocKey),
          },
        }),
    );

    const docAnswer = await submitCommand(
      {
        id: "call-3",
        key: "ops.read",
        target: { kind: "document", key: requestedDocKey },
        input: {
          op: { key: "pointers.list", effect: "Read" },
          request: { threadId: "t-1" },
        },
      },
      client,
    );
    expect(requests[0]?.method).toBe("POST");
    expect(requests[0]?.url).toBe("/call");
    expect(requests[0]?.headers.get(HOST_RPC_DOCUMENT_KEY_HEADER)).toBe(
      encodeURIComponent(requestedDocKey),
    );
    expect(requests[0]?.headers.get("content-type")).toBe("application/json");
    expect(requests[0]?.hasSignal).toBe(true);
    expect(requests[0]?.body).toEqual({ key: "pointers.list", request: { threadId: "t-1" } });
    expect(docAnswer).toMatchObject({
      state: "answered",
      result: {
        kind: "value",
        op: "pointers.list",
        value: { threadId: "t-1", pointers: [] },
        document: resolvedDocKey,
        request: { threadId: "t-1" },
      },
    });

    await submitCommand(
      {
        id: "call-4",
        key: "ops.read",
        target: { kind: "session", session: "bridge-42" },
        input: {
          op: { key: "pointers.list", effect: "Read" },
          request: { threadId: "t-1" },
        },
      },
      client,
    );
    expect(requests[1]?.headers.get(HOST_RPC_BRIDGE_SESSION_HEADER)).toBe("bridge-42");
  });

  test("rejects malformed native operation response during opResponseSchema decoding", async () => {
    const { client } = makeClient(() => Response.json({ malformed: true }));
    await expect(
      submitCommand(
        {
          id: "call-5",
          key: "ops.read",
          target: { kind: "host" },
          input: {
            op: { key: "pointers.list", effect: "Read" },
            request: { threadId: "t-1" },
          },
        },
        client,
      ),
    ).rejects.toThrow();
  });

  test("propagates refusal errors from non-ok responses", async () => {
    const { client } = makeClient(() =>
      Response.json({ error: { message: "Refused by host" } }, { status: 409 }),
    );
    await expect(
      submitCommand(
        {
          id: "call-6",
          key: "action.cancel",
          target: { kind: "host" },
          input: { id: "act-123" },
        },
        client,
      ),
    ).rejects.toThrow("Refused by host");
  });
});
