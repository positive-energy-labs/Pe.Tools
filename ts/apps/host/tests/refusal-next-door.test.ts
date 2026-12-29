import { HOST_CONTEXT_HEADER } from "@pe/host-contracts/contracts";
import { walls } from "@pe/host-contracts/agent";
import { reveal } from "@pe/host-contracts/credential-read";
import { expect, test } from "vite-plus/test";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { bootHost, DOC_KEY, jsonReply, openMcpSession, rawHttp } from "./action-host.ts";

const CLOSED_KEY = `${DOC_KEY.slice(0, -1)}${DOC_KEY.endsWith("0") ? "1" : "0"}`;
const script = { key: "op:scripting.execute", input: { scriptContent: 'WriteLine("x");' } };

test("a refusal carries its wall's next door through the act door, the call door and Pea's tool", async () => {
  const host = await bootHost({ exchange: () => jsonReply({}) });
  const context = mintContext({ kind: "human", via: "local" });
  const post = async (path: string, body: unknown) => {
    const answer = await rawHttp(host.baseUrl + path, {
      method: "POST",
      headers: { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(context) },
      body: JSON.stringify(body),
    });
    return JSON.parse(answer.text);
  };
  try {
    expect(walls["target.closed"]).toBe("op:instances.open");
    expect(walls["revit.command.refused"]).toBeNull();
    expect(walls["operation.mutation"]).toBeNull();

    const closed = { ...script, target: { kind: "document", key: CLOSED_KEY } };
    expect(await post("/pe/do", closed)).toMatchObject({
      kind: "refused",
      code: "target.closed",
      next: "op:instances.open",
    });

    const stranded = await post("/pe/do", { key: "revit:ID_VIEW_DEFAULT_3DVIEW" });
    expect(stranded).toMatchObject({ kind: "refused", code: "revit.command.refused" });
    expect(stranded).not.toHaveProperty("next");

    const answer = await post("/call", { key: "scripting.execute", request: script.input });
    const { refusal } = answer.error.details;
    expect(refusal).toMatchObject({ code: "operation.mutation", reason: expect.any(String) });
    expect(refusal).not.toHaveProperty("next");

    const mcp = await openMcpSession(host.baseUrl, {}, "next-door-agent");
    const done = await mcp.callTool("pe_do", { ...script, documentKey: CLOSED_KEY });
    expect(done.isError, done.text).toBe(true);
    expect(done.parsed.refusal).toMatchObject({
      code: "target.closed",
      reason: expect.any(String),
      next: "op:instances.open",
    });
  } finally {
    retireContext(context);
    await host.close();
  }
});
