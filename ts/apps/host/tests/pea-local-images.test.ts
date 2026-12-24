import { PE_MCP_PATH } from "@pe/host-contracts/contracts";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { expect, test } from "vite-plus/test";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { bootHost, jsonReply, rawHttp } from "./action-host.ts";

const bytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAIAAAAuKetIAAAAQklEQVR42u3PQQkAAAgEsIt28Y1lBb/CYAWWaV+LgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgMDVAtJZYOIRXD8WAAAAAElFTkSuQmCC",
  "base64",
);

test("read_image and read_document show Pea the same picture from any folder on the machine", async () => {
  const share = mkdtempSync(join(tmpdir(), "Project share "));
  const photo = join(share, "Site photo.png");
  writeFileSync(photo, bytes);
  expect(relative(process.cwd(), photo)).toMatch(/^\.\./);

  const host = await bootHost({ exchange: () => jsonReply({ verdict: "ok", result: {} }) });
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

    const document = await call("read_document", { path: photo, image: true });
    expect(document.content).toContainEqual(expect.objectContaining({ type: "image" }));

    expect(await call("read_image", { filePath: photo })).toEqual({
      content: [
        { type: "text", text: `${photo} (${bytes.length} bytes, image/png)` },
        { type: "image", data: bytes.toString("base64"), mimeType: "image/png" },
      ],
    });

    const missing = join(share, "Gone.png");
    expect(await call("read_image", { filePath: missing })).toMatchObject({
      isError: true,
      content: [{ text: `Image not found: "${missing}".` }],
    });
  } finally {
    await host.close();
    rmSync(share, { recursive: true, force: true });
  }
});
