import { PeaCliCommands } from "@pe/mcps";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { reveal } from "@pe/host-contracts/credential-read";
import { HOST_CONTEXT_VARIABLE } from "@pe/host-contracts/contracts";
import { PE_MCP_PATH } from "@pe/host-contracts/contracts";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { expect, test } from "vite-plus/test";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { bootHost, jsonReply, rawHttp } from "./action-host.ts";

const bytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAIAAAAuKetIAAAAQklEQVR42u3PQQkAAAgEsIt28Y1lBb/CYAWWaV+LgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgMDVAtJZYOIRXD8WAAAAAElFTkSuQmCC",
  "base64",
);

test("Image and Page evidence show Pea the picture itself", async () => {
  const share = mkdtempSync(join(tmpdir(), "Project share "));
  const photo = join(share, "Site photo.png");
  writeFileSync(photo, bytes);
  expect(relative(process.cwd(), photo)).toMatch(/^\.\./);

  const webRoot = join(share, "web");
  mkdirSync(webRoot);
  writeFileSync(join(webRoot, "index.html"), "<!doctype html><title>Pe</title><p>Riser sketch</p>");
  const host = await bootHost({
    webRoot,
    exchange: () => jsonReply({ verdict: "ok", result: {} }),
  });
  try {
    const post = (payload: unknown, session?: string) =>
      rawHttp(`${host.baseUrl}${PE_MCP_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(session ? { "mcp-session-id": session } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...(payload as object) }),
      });
    const opened = await post({
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "local-images", version: "1.0.0" },
      },
    });
    const call = async (name: string, args: Record<string, unknown>) => {
      const reply = await post(
        { method: "tools/call", params: { name, arguments: args } },
        String(opened.headers["mcp-session-id"]),
      );
      return JSON.parse(reply.text).result;
    };

    const tools = JSON.parse(
      (await post({ method: "tools/list", params: {} }, String(opened.headers["mcp-session-id"])))
        .text,
    ).result.tools;
    expect(tools.map((t: { name: string }) => t.name).sort()).toEqual([
      "find",
      "look",
      "pe_feedback",
      "run",
    ]);
    const cli = new PeaCliCommands({ hostBaseUrl: host.baseUrl }).commands();
    const context = mintContext({ kind: "human", via: "cli" });
    const old = process.env[HOST_CONTEXT_VARIABLE],
      log = console.log;
    const printed: string[] = [];
    try {
      process.env[HOST_CONTEXT_VARIABLE] = reveal(context);
      console.log = (line: string) => printed.push(line);
      await cli.look.run!({ values: { kind: "image", path: photo }, positionals: [] } as never);
      expect(JSON.parse(printed.at(-1)!)).toMatchObject({
        mediaType: "image/png",
        data: bytes.toString("base64"),
      });
      await cli.run.run!({
        values: { source: "export default ({x})=>x+1", input: '{"x":41}' },
        positionals: [],
      } as never);
      const receipt = JSON.parse(printed.at(-1)!);
      expect(receipt).toMatchObject({ status: "succeeded", result: 42 });
      expect(
        (
          await rawHttp(host.baseUrl + "/runs/" + receipt.runId, {
            headers: { "x-pe-context": reveal(context) },
          })
        ).text,
      ).toContain(receipt.runId);
    } finally {
      console.log = log;
      if (old === undefined) delete process.env[HOST_CONTEXT_VARIABLE];
      else process.env[HOST_CONTEXT_VARIABLE] = old;
      retireContext(context);
    }
    const image = await call("look", { kind: "image", path: photo });
    expect(image.content[1], JSON.stringify(image)).toEqual({
      type: "image",
      data: bytes.toString("base64"),
      mimeType: "image/png",
    });
    expect(JSON.parse(image.content[0].text)).toMatchObject({
      kind: "pixels",
      bytes: bytes.length,
    });
    const captured = await call("look", { kind: "page", url: host.baseUrl });
    expect(captured.content[1]).toMatchObject({ type: "image", mimeType: "image/png" });
    expect(Buffer.from(captured.content[1].data, "base64").subarray(1, 4).toString()).toBe("PNG");

    const missing = join(share, "Gone.png");
    expect(await call("look", { kind: "image", path: missing })).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining("Gone.png") }],
    });
  } finally {
    await host.close();
    rmSync(share, { recursive: true, force: true });
  }
});
