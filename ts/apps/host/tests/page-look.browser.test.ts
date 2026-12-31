import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { routeAddress, subjectRefCodeSchema } from "@pe/host-contracts/agent";
import { PE_SIGN_IN_PATH } from "@pe/host-contracts/contracts";
import { expect, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { capturePageUrl } from "../src/evidence/page-look.ts";
import { signInDoor } from "../src/plugin.ts";
import { bootHost, DOC_KEY, openMcpSession } from "./action-host.ts";
import { FAN, fanWorld } from "./fans-put-back-world.ts";

const shots = join(import.meta.dirname, "../../../../.artifacts/page-look");

function bootFans(embeds: string[], intercept?: Parameters<typeof bootHost>[0]["onRequest"]) {
  mkdirSync(shots, { recursive: true });
  return bootHost({
    webRoot: webClient,
    exchange: fanWorld(null, { target: "missing", terminals: [40, 41, 42] }).exchange,
    asksProjectHome: true,
    onRequest(req, res, proceed) {
      if (intercept?.(req, res, proceed)) return true;
      if (req.url?.split("?")[0] === PE_SIGN_IN_PATH) {
        void signInDoor(
          {
            authenticateRequest: async () => ({ kind: "absent" }),
            issueDesktopSession: async () => undefined,
          },
          req,
          res,
          req.socket.localPort!,
        ).catch(() => res.destroy());
        return true;
      }
      if (req.url?.startsWith("/_t3/")) {
        embeds.push(req.url);
        res.writeHead(200, { "content-type": "text/html" });
        res.end(
          `<!doctype html>T3 stand-in<script>parent.postMessage({type:"pe:ready"},location.origin)</script>`,
        );
        return true;
      }
      if (req.url === "/.well-known/t3/environment") {
        setTimeout(() => res.end(JSON.stringify({ environmentId: "test" })), 900);
        return true;
      }
      return false;
    },
  });
}

test("look waits for Fans while chat retries and reports a stalled first Host answer", async () => {
  let stall = false;
  let held = 0;
  let answered = 0;
  let chat503s = 0;
  const embeds: string[] = [];
  const host = await bootFans(embeds, (req, res, proceed) => {
    if (!stall && req.url === "/.well-known/t3/environment") {
      chat503s++;
      res.writeHead(503).end();
      return true;
    }
    if (req.url !== "/pe/reads/value") return false;
    held++;
    if (stall) return true;
    const timer = setTimeout(() => {
      answered++;
      proceed();
    }, 900);
    res.once("close", () => clearTimeout(timer));
    return true;
  });
  const url =
    host.baseUrl +
    routeAddress("fans").link(
      { fan: { kind: "ids", ids: [subjectRefCodeSchema.parse(`${FAN}#port:0`)] } },
      { target: DOC_KEY },
    );
  try {
    const start = Date.now();
    const shot = await capturePageUrl({
      url,
      width: 1440,
      height: 900,
      scratchRoot: host.isolatedRoot,
    });
    writeFileSync(join(shots, "fans.png"), shot.bytes);
    writeFileSync(
      join(shots, "fans.json"),
      JSON.stringify(
        { ms: Date.now() - start, held, answered, chat503s, embeds, text: shot.text },
        null,
        2,
      ),
    );
    expect.soft(held).toBeGreaterThan(0);
    expect.soft(answered).toBeGreaterThan(0);
    expect.soft(chat503s).toBeGreaterThan(1);
    expect.soft(embeds).toEqual([]);
    expect.soft(shot.text).toContain("Starting Pea…");
    expect.soft(shot.text).toContain("FC-1 / port 0");
    expect.soft(shot.text).toContain("PE_M_Fan_ExternalStaticPressure");
    expect.soft(shot.text).not.toMatch(/No Revit is connected|Loading Fans/);

    stall = true;
    held = 0;
    const mcp = await openMcpSession(host.baseUrl, {});
    const began = Date.now();
    const reply = await mcp.callTool("look", { kind: "page", url, width: 1440, height: 900 });
    const ms = Date.now() - began;
    writeFileSync(join(shots, "stall.json"), JSON.stringify({ ms, held, reply }, null, 2));
    expect(held).toBeGreaterThan(0);
    expect(reply.isError).toBe(true);
    expect(reply.text).toMatch(/still loading/i);
    expect(reply.text).toContain("Try look again");
    expect(ms).toBeGreaterThanOrEqual(8_000);
    expect(ms).toBeLessThan(20_000);
  } finally {
    await host.close();
  }
});

test("look captures the Fans page when Revit is disconnected", async () => {
  const embeds: string[] = [];
  const host = await bootFans(embeds);
  try {
    await host.setSessions([]);
    const mcp = await openMcpSession(host.baseUrl, {});
    const began = Date.now();
    const reply = await mcp.callTool("look", {
      kind: "page",
      url: host.baseUrl + "/fans",
      width: 1440,
      height: 900,
    });
    writeFileSync(
      join(shots, "disconnected.json"),
      JSON.stringify({ ms: Date.now() - began, embeds, reply }, null, 2),
    );
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.parsed).toMatchObject({ kind: "pixels", mimeType: "image/png" });
    const pixels = readFileSync(String(reply.parsed.blobPath));
    writeFileSync(join(shots, "disconnected.png"), pixels);
    expect(pixels.subarray(1, 4).toString()).toBe("PNG");
    expect(embeds).toEqual(["/_t3/?embed=pea"]);
  } finally {
    await host.close();
  }
});
