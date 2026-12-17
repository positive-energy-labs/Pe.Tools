import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeHttpServer } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { expect, test } from "vite-plus/test";
import { staticSpaLayer } from "../src/static-spa.ts";

test.each(["live", "recorded"])(
  "non-HTML assets keep their immutable policy on revalidation (%s)",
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
      writeFileSync(join(root, "assets", "document.html"), "<title>Document</title>");
      const immutable = "public, max-age=31536000, immutable";
      const requests = [
        { path: "/", status: 200, cache: "no-cache" },
        { path: "/settings", status: 200, cache: "no-cache" },
        { path: "/crossing", status: 200, cache: "no-cache" },
        { path: "/change-picture", status: 200, cache: "no-cache" },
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
      for (const [path, cache] of [
        ["/assets/chunk.js", immutable],
        ["/assets/document.html", "no-cache"],
        ["/assets/route", "no-cache"],
      ]) {
        const url = `http://host${path}`;
        const headers = new Headers({ accept: "text/html" });
        const initial = await web.handler(new Request(url, { headers }));
        const etag = initial.headers.get("etag");
        expect(etag, path).toBeTruthy();
        await initial.arrayBuffer();
        headers.set("if-none-match", etag!);
        const unchanged = await web.handler(new Request(url, { headers }));
        expect(unchanged.status, path).toBe(304);
        expect(unchanged.headers.get("cache-control"), path).toBe(cache);
      }
    } finally {
      await web.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
