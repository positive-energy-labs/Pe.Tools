import { redactDiagnosticLines } from "@pe/agent-contracts/diagnostic-redaction";
import { expect, test, vi } from "vite-plus/test";
import { makeAutodeskSignIn } from "../src/autodesk-sign-in.ts";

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
