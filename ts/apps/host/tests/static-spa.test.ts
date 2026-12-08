import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeHttpServer } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { expect, test } from "vite-plus/test";
import { staticSpaLayer } from "../src/static-spa.ts";

test.each(["live", "recorded"])(
  "only successful, non-HTML assets are immutable (%s)",
  async (lane) => {
    const root = mkdtempSync(join(tmpdir(), "pe-static-spa-"));
    const web = HttpRouter.toWebHandler(
      staticSpaLayer(
        root,
        lane === "recorded" ? Effect.succeed(HttpServerResponse.empty({ status: 409 })) : undefined,
      ).pipe(Layer.provide(NodeHttpServer.layerHttpServices)),
    );
    try {
      mkdirSync(join(root, "assets"));
      writeFileSync(join(root, "index.html"), "<title>SPA</title>");
      writeFileSync(join(root, "manifest.json"), "{}");
      writeFileSync(join(root, "assets", "chunk.js"), "export const n = 1;");
      const immutable = "public, max-age=31536000, immutable";
      const requests = [
        { path: "/", status: 200, cache: "no-cache" },
        { path: "/fans", status: 200, cache: "no-cache" },
        { path: "/assets/route", status: 200, cache: "no-cache" },
        { path: "/manifest.json", status: 200, cache: "no-cache" },
        { path: "/assets/missing.js", status: 404, cache: "no-cache" },
        { path: "/assets/chunk.js", status: 200, cache: immutable },
        { path: "/assets/chunk.js?build=new", status: 206, cache: immutable, range: "bytes=0-5" },
      ];
      for (const { path, status, cache, range } of requests) {
        const headers = new Headers({ accept: "text/html" });
        if (range) headers.set("range", range);
        const response = await web.handler(new Request(`http://host${path}`, { headers }));
        expect(response.status, path).toBe(status);
        expect(response.headers.get("cache-control"), path).toBe(cache);
        await response.arrayBuffer();
      }
    } finally {
      await web.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
