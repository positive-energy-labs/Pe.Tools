import { readCredential, reveal, type Secret } from "@pe/host-contracts/credential-read";
import { createHmac, randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { Effect, FileSystem, Option, Schema } from "effect";
import { z } from "zod";
import { stateKind, updateState, type StateRoot } from "@pe/host-contracts/kinds";
import { runHostChild } from "@pe/host-internal/host-child";

const secretFile = stateKind({
  schema: z.string().min(1),
  place: () => "Inference credentials",
  segments: () => ["secrets", "inference.json"],
});
const contents = Schema.Struct({
  seed: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
});
class InferenceSecretFailure extends Schema.TaggedError<InferenceSecretFailure>()(
  "InferenceSecretFailure",
  { operation: Schema.Literals(["write", "protect", "unprotect"]) },
) {}

// The HMAC seed is DPAPI-protected on Windows. On other
// platforms the state store's private file permissions protect the machine-local state.
const transform = Effect.fn("InferenceSecrets.transform")(function* (
  operation: "protect" | "unprotect",
  text: string,
) {
  if (process.platform !== "win32") return text;
  const method = operation === "protect" ? "Protect" : "Unprotect";
  const command = `$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Security; [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${method}([Convert]::FromBase64String([Console]::In.ReadToEnd()), $null, [Security.Cryptography.DataProtectionScope]::CurrentUser))`;
  const powershell = join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const result = yield* runHostChild(
    powershell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(command, "utf16le").toString("base64"),
    ],
    {
      input: operation === "protect" ? Buffer.from(text, "utf8").toString("base64") : text,
    },
  ).pipe(Effect.mapError(() => new InferenceSecretFailure({ operation })));
  const output = result.stdout.trim();
  if (result.exitCode !== 0 || !output) return yield* new InferenceSecretFailure({ operation });
  return operation === "unprotect" ? Buffer.from(output, "base64").toString("utf8") : output;
});

declare const secretDigest: unique symbol;
export type SecretDigest = string & { readonly [secretDigest]: true };

function derive(
  seed: Buffer,
  domain: "seed" | "fingerprint" | "firm-setup" | "gateway-setup" | "gateway-reference",
  ...material: string[]
) {
  const message =
    domain === "seed"
      ? "Pea inference fingerprint seed"
      : domain === "fingerprint"
        ? material[0]!
        : JSON.stringify(["Pea inference", domain, ...material]);
  return createHmac("sha256", seed).update(message, "utf8").digest("hex") as SecretDigest;
}

export const inferenceDerivations = (seed: Buffer) => ({
  seedId: derive(seed, "seed"),
  digest: (key: Secret) => derive(seed, "fingerprint", reveal(key)),
  firmSetup: (engine: string, root: string, key: Secret) =>
    derive(seed, "firm-setup", engine, root, reveal(key)),
  gatewaySetup: (engine: string, payer: string, gateway: string) =>
    derive(seed, "gateway-setup", engine, payer, gateway),
  gatewayReference: (gateway: string) => derive(seed, "gateway-reference", gateway).slice(0, 16),
});
const decodeEnvelope = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.NonEmptyString));
const decodeSeed = Schema.decodeUnknownOption(Schema.fromJsonString(contents));
const decode = Effect.fn("InferenceSecrets.decode")(function* (bytes: string | undefined) {
  const envelope = Option.getOrUndefined(decodeEnvelope(bytes));
  return Option.getOrUndefined(
    decodeSeed(envelope ? yield* transform("unprotect", envelope) : undefined),
  );
});

export const openKeyFingerprint = Effect.fn("InferenceSecrets.open")(function* (
  machine: StateRoot,
) {
  const file = secretFile.in(machine);
  const fs = yield* FileSystem.FileSystem;
  const readBytes = fs
    .readFileString(file.path)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));
  let bytes = yield* readBytes;
  let state = yield* decode(bytes);
  if (!state) {
    state = { seed: randomBytes(32).toString("hex") };
    const envelope = yield* transform("protect", JSON.stringify(state));
    const encoded = JSON.stringify(envelope);
    if (bytes === undefined) {
      // Publish complete bytes with an exclusive hard link. A concurrent reader can never
      // mistake a partially written first seed for a malformed one.
      const won = yield* Effect.scoped(
        Effect.gen(function* () {
          const parent = dirname(file.path);
          yield* fs.makeDirectory(parent, { recursive: true });
          const staging = yield* fs.makeTempDirectoryScoped({ directory: parent });
          const pending = join(staging, "seed");
          yield* fs.writeFileString(pending, encoded, { mode: 0o600 });
          return yield* fs.link(pending, file.path).pipe(
            Effect.as(true),
            Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.succeed(false)),
          );
        }),
      );
      bytes = won ? encoded : yield* readBytes;
      if (!won) {
        state = yield* decode(bytes);
        if (!state) return yield* new InferenceSecretFailure({ operation: "write" });
      }
    } else {
      const previous = Option.getOrUndefined(decodeEnvelope(bytes));
      const current = yield* Effect.try({
        try: () =>
          updateState(file, (stored) =>
            stored === undefined || stored === previous ? envelope : stored,
          ),
        catch: () => new InferenceSecretFailure({ operation: "write" }),
      });
      if (current === envelope) {
        yield* Effect.logWarning("Pea replaced the malformed saved inference secret.");
        bytes = encoded;
      } else {
        bytes = yield* readBytes;
        state = yield* decode(bytes);
        if (!state) return yield* new InferenceSecretFailure({ operation: "write" });
      }
    }
  }

  const seed = Buffer.from(reveal(readCredential(() => state.seed)), "hex");
  return {
    isCurrent: fs.readFileString(file.path).pipe(
      Effect.map((current) => current === bytes),
      Effect.orElseSucceed(() => false),
    ),
    ...inferenceDerivations(seed),
  };
});
