import { createHash } from "node:crypto";
import { readCredential } from "@pe/host-contracts/credential-read";
import { expect, test } from "vite-plus/test";
import { makeEngineDiagnostics } from "../src/engine/diagnostic.ts";
import { inferenceDerivations } from "../src/engine/inference-secrets.ts";

test("inference fingerprints are stable within a seed and keyed to the credential", () => {
  const value = "fixture-inference-credential";
  const key = readCredential("fixture:t3-secret-redaction", () => value);
  const replacement = readCredential("fixture:t3-secret-replacement", () => value + "-new");
  const fingerprint = inferenceDerivations(Buffer.alloc(32, 1));
  const digest = fingerprint.digest(key);

  expect(digest).toMatch(/^[0-9a-f]{64}$/);
  expect(fingerprint.digest(key)).toBe(digest);
  expect(fingerprint.digest(replacement)).not.toBe(digest);
  expect(inferenceDerivations(Buffer.alloc(32, 2)).digest(key)).not.toBe(digest);
  expect(digest.slice(0, 16)).not.toBe(
    createHash("sha256").update(value).digest("hex").slice(0, 16),
  );
});

test("recorded T3 frames redact credentials, launch arguments and known secret text", () => {
  const secret = "fixture-known-credential";
  const diagnostics = makeEngineDiagnostics(() => [secret]);
  const written: string[] = [];
  diagnostics.recordFrame(
    (line) => written.push(line),
    JSON.stringify({
      launchArgs: ["--fixture-private-argument"],
      environment: [
        { name: "OPENAI_API_KEY", value: "fixture-provider-value", valueRedacted: true },
      ],
      diagnostic: `Connection failed for ${secret}`,
    }),
  );

  expect(written).toHaveLength(1);
  expect(JSON.parse(written[0]!)).toEqual({
    launchArgs: "[redacted]",
    environment: [{ name: "OPENAI_API_KEY", value: "[redacted]", valueRedacted: true }],
    diagnostic: "Connection failed for [redacted]",
  });
});
