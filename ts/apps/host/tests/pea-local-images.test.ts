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

test("read_image, read_document and capture_page show Pea the picture itself", async () => {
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

    const document = await call("read_document", { path: photo, image: true });
    expect(document.content).toContainEqual(expect.objectContaining({ type: "image" }));

    expect(await call("read_image", { filePath: photo })).toEqual({
      content: [
        { type: "text", text: `${photo} (${bytes.length} bytes, image/png)` },
        { type: "image", data: bytes.toString("base64"), mimeType: "image/png" },
      ],
    });

    const published = await call("pe_do", {
      kind: "page",
      slug: "riser-sketch",
      title: "Riser sketch",
      html: '<!doctype html><html><head><meta charset="utf-8"><title>Riser sketch</title></head><body><svg width="200" height="80"><rect x="8" y="8" width="120" height="48" fill="#dbeafe" stroke="#1d4ed8"/></svg></body></html>',
    });
    expect(published.isError, JSON.stringify(published)).not.toBe(true);
    const captured = await call("capture_page", { key: "page:@pages/riser-sketch" });
    expect(captured.content[0].text).toContain("capturePath: ");
    expect(captured.content[1]).toMatchObject({ type: "image", mimeType: "image/png" });
    expect(Buffer.from(captured.content[1].data, "base64").subarray(1, 4).toString()).toBe("PNG");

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
