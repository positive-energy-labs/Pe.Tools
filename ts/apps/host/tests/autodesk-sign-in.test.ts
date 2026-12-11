import { redactDiagnosticLines } from "@pe/host-contracts/agent/diagnostic-redaction";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { expect, test, vi } from "vite-plus/test";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { makeAutodeskSignIn } from "../src/autodesk-sign-in.ts";
import { callRouteOver, detachedBridge, journalAt, testHostInputs } from "./effect-test.ts";
import { serveRoutes } from "./real-server.ts";

const status = {
  exists: false,
  hasRefreshToken: false,
  flowKind: "ThreeLeggedConfidential",
  scopeProfile: "ParameterService",
};

test("Host reuses one native process and decodes each Autodesk reply in order", async () => {
  const exchange = vi
    .fn()
    .mockResolvedValueOnce(JSON.stringify({ exitCode: 0, result: status }))
    .mockResolvedValueOnce(
      JSON.stringify({
        exitCode: 0,
        result: {
          flowKind: status.flowKind,
          scopeProfile: "AutomationUserContext",
          expiresAtUtc: "2030-01-01T00:00:00Z",
          accessToken: "fixture-access-0000",
          refreshToken: "unexpected-refresh-fixture",
        },
      }),
    );
  const close = vi.fn();
  const start = vi.fn(() => ({ exchange, close }));
  const aps = makeAutodeskSignIn(start);
  try {
    const [found, token] = await Promise.all([
      aps.status({}),
      aps.token({ scopeProfile: "AutomationUserContext" }),
    ]);
    expect(found).toEqual(status);
    expect(token).toEqual({
      flowKind: status.flowKind,
      scopeProfile: "AutomationUserContext",
      expiresAtUtc: "2030-01-01T00:00:00Z",
      accessToken: "fixture-access-0000",
    });
    expect(redactDiagnosticLines("Autodesk error fixture-access-0000")).toBe(
      "Autodesk error [redacted]",
    );
    expect(start).toHaveBeenCalledOnce();
    expect(exchange.mock.calls).toEqual([
      ["status", {}],
      ["token", { scopeProfile: "AutomationUserContext" }],
    ]);
  } finally {
    aps.close();
  }
  expect(close).toHaveBeenCalledOnce();
});

test("native auth failures retain their status and malformed replies never echo captured output", async () => {
  const exchange = vi
    .fn()
    .mockResolvedValueOnce(JSON.stringify({ exitCode: 4, problem: "signInRequired" }))
    .mockResolvedValueOnce("unexpected bytes with fixture-secret-0000");
  const close = vi.fn();
  const aps = makeAutodeskSignIn(() => ({ exchange, close }));
  try {
    await expect(aps.token({})).rejects.toMatchObject({
      key: "aps.auth.token",
      statusCode: 409,
      note: "Sign in to Autodesk explicitly, then retry.",
    });
    await expect(aps.status({})).rejects.toMatchObject({
      key: "aps.auth.status",
      statusCode: 503,
      note: "The native Autodesk sign-in command is unavailable.",
    });
    expect(close).toHaveBeenCalledOnce();
  } finally {
    aps.close();
  }
});

test("Host status and token finish while the one-shot Autodesk login is waiting", async () => {
  const loginReply = Promise.withResolvers<string>();
  const statusReply = JSON.stringify({ exitCode: 0, result: status });
  const login = { exchange: vi.fn(() => loginReply.promise), close: vi.fn() };
  const serve = {
    exchange: vi
      .fn()
      .mockResolvedValueOnce(statusReply)
      .mockResolvedValueOnce(
        JSON.stringify({
          exitCode: 0,
          result: {
            flowKind: status.flowKind,
            scopeProfile: status.scopeProfile,
            expiresAtUtc: "2030-01-01T00:00:00Z",
            accessToken: "fixture-access-concurrent",
          },
        }),
      ),
    close: vi.fn(),
  };
  const start = vi.fn((mode) => (mode === "login" ? login : serve));
  const aps = makeAutodeskSignIn(start);
  const signingIn = aps.login({});
  try {
    await expect(aps.status({})).resolves.toEqual(status);
    await expect(aps.token({})).resolves.toMatchObject({
      accessToken: "fixture-access-concurrent",
    });
    expect(start.mock.calls).toEqual([["login"], ["serve"]]);
    expect(login.exchange).toHaveBeenCalledExactlyOnceWith("login", {});
    expect(serve.exchange.mock.calls).toEqual([
      ["status", {}],
      ["token", {}],
    ]);
  } finally {
    loginReply.resolve(statusReply);
    try {
      await expect(signingIn).resolves.toEqual(status);
    } finally {
      aps.close();
    }
  }
  expect(login.close).toHaveBeenCalledOnce();
});

test("a human can submit Autodesk logout with an empty input through action admission", async () => {
  const root = await mkdtemp(join(tmpdir(), "pe-autodesk-action-"));
  const local = vi.fn(() => Effect.succeed({ loggedOut: true }));
  try {
    const server = await serveRoutes(
      callRouteOver(
        journalAt(join(root, "journal.jsonl"), Date.now),
        undefined,
        {},
        { local },
      ).pipe(Layer.provide(testHostInputs)),
      detachedBridge(),
      undefined,
      { kind: "human", via: "cli" },
    );
    try {
      const id = randomUUID();
      const submitted = await fetch(server.base + "/actions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, key: "aps.auth.logout", target: { kind: "host" }, input: {} }),
      });
      expect(submitted.ok).toBe(true);
      const receipt = await fetch(`${server.base}/actions?id=${id}&wait=5000`);
      expect(await receipt.json()).toEqual([
        expect.objectContaining({ id, key: "aps.auth.logout", state: "succeeded" }),
      ]);
      expect(local).toHaveBeenCalledOnce();
    } finally {
      await server.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
