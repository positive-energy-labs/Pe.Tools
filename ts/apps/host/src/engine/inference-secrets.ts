import { createHmac, randomBytes } from "node:crypto";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { z } from "zod";
import { read, stateKind, writeState, type StateRoot } from "@pe/host-contracts/kinds";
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
  { operation: Schema.Literals(["read", "write", "protect", "unprotect"]) },
) {}

// The HMAC seed is DPAPI-protected on Windows. On other
// platforms writeState's private file permissions protect the machine-local state.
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

export const openKeyFingerprint = Effect.fn("InferenceSecrets.open")(function* (
  machine: StateRoot,
) {
  const file = secretFile.in(machine);
  const saved = yield* Effect.sync(() => read(file));
  const persist = Effect.fn("InferenceSecrets.persist")(function* (next: typeof contents.Type) {
    const protectedText = yield* transform("protect", JSON.stringify(next));
    yield* Effect.try({
      try: () => writeState(file, JSON.stringify(protectedText)),
      catch: () => new InferenceSecretFailure({ operation: "write" }),
    });
  });
  let state: typeof contents.Type;
  if (saved.kind === "ok") {
    const plain = yield* transform("unprotect", saved.value);
    state = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(contents))(plain).pipe(
      Effect.mapError(() => new InferenceSecretFailure({ operation: "read" })),
    );
  } else if (saved.kind === "missing") {
    state = { seed: randomBytes(32).toString("hex") };
    yield* persist(state);
  } else return yield* new InferenceSecretFailure({ operation: "read" });

  const seed = Buffer.from(state.seed, "hex");
  // First 16 hex digits of HMAC-SHA256 over the UTF-8 key with a per-install secret.
  return (key: string) => createHmac("sha256", seed).update(key, "utf8").digest("hex").slice(0, 16);
});
