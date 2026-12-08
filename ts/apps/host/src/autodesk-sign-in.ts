import { readCredential } from "@pe/host-contracts/credential-read";
import {
  apsLogoutResultSchema,
  apsPersistedTokenStatusSchema,
  apsTokenResultSchema,
  type ApsTokenRequest,
} from "@pe/host-contracts/operation-types";
import { trayOwnerArguments } from "@pe/host-contracts/service-identity";
import { spawnHostChild } from "@pe/host-internal/host-child";
import { LocalOpError } from "@pe/host-internal/local-error";
import { Effect, Schema } from "effect";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { hostOwnership } from "./host-ownership.ts";
import { installedTrayExecutable } from "./installed-tray.ts";

type Operation = "status" | "login" | "logout" | "token";
const reply = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ exitCode: Schema.Literal(0), result: Schema.Unknown }),
    Schema.Struct({
      exitCode: Schema.Literals([2, 3, 4, 5, 6]),
      problem: Schema.Literals([
        "invalidRequest",
        "credentials",
        "signInRequired",
        "stateUnavailable",
        "authFailed",
      ]),
    }),
  ]),
);
const problems = {
  invalidRequest: [400, "The Autodesk sign-in request is invalid."],
  credentials: [409, "Check the Autodesk client configuration in state/aps-auth/credentials.json."],
  signInRequired: [409, "Sign in to Autodesk explicitly, then retry."],
  stateUnavailable: [409, "The saved Autodesk sign-ins are busy or unavailable."],
  authFailed: [502, "Autodesk sign-in failed."],
} as const;

function executablePath() {
  if (hostOwnership.lane === "installed") return installedTrayExecutable();
  if (!hostOwnership.sourceRoot) throw Error("The auth process needs the Host checkout.");
  return join(
    hostOwnership.sourceRoot,
    ".artifacts",
    "build",
    "Pe.Host.Tray",
    "Debug.R25",
    "Pe.Host.Tray.exe",
  );
}

function startNativeAuth() {
  const child = spawnHostChild(
    "Autodesk sign-in",
    executablePath(),
    [...trayOwnerArguments(hostOwnership), "aps", "serve"],
    { stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
  );
  const { stdin, stdout } = child;
  if (!stdin || !stdout) {
    child.kill();
    throw Error("Autodesk sign-in needs redirected input and output.");
  }
  const lines = createInterface({ input: stdout });
  const replies = lines[Symbol.asyncIterator]();
  child.on("error", () => lines.close());
  return {
    async exchange(operation: Operation, requestBody: ApsTokenRequest) {
      await new Promise<void>((resolve, reject) =>
        stdin.write(JSON.stringify({ operation, requestBody }) + "\n", (error) =>
          error ? reject(error) : resolve(),
        ),
      );
      const next = await replies.next();
      if (next.done) throw Error("Autodesk sign-in process exited");
      return next.value;
    },
    close() {
      stdin.end();
      lines.close();
      stdout.destroy();
      child.unref();
    },
  };
}

export function makeAutodeskSignIn(start = startNativeAuth) {
  let child: ReturnType<typeof startNativeAuth> | undefined;
  let closed = false;
  let queued = 0;
  let tail = Promise.resolve();
  const request = <S extends Schema.Decoder<unknown, never>>(
    operation: Operation,
    input: ApsTokenRequest,
    schema: S,
  ): Promise<S["Type"]> => {
    const key = `aps.auth.${operation}`;
    if (queued >= 16)
      return Promise.reject(new LocalOpError(key, "The Autodesk sign-in queue is full.", 503));
    queued++;
    const result = tail.then(async () => {
      if (closed) throw new LocalOpError(key, "Autodesk sign-in is shutting down.", 503);
      let response: typeof reply.Type;
      try {
        child ??= start();
        response = Schema.decodeUnknownSync(reply)(await child.exchange(operation, input));
      } catch {
        child?.close();
        child = undefined;
        throw new LocalOpError(key, "The native Autodesk sign-in command is unavailable.", 503);
      }
      if (response.exitCode !== 0) {
        const [status, message] = problems[response.problem];
        throw new LocalOpError(key, message, status);
      }
      try {
        return Schema.decodeUnknownSync(schema)(response.result);
      } catch {
        throw new LocalOpError(key, "The native Autodesk sign-in result is invalid.", 502);
      }
    });
    const settled = result.finally(() => {
      queued--;
    });
    tail = settled.then(
      () => undefined,
      () => undefined,
    );
    return settled;
  };
  return {
    status: (input: ApsTokenRequest) => request("status", input, apsPersistedTokenStatusSchema),
    login: (input: ApsTokenRequest) => request("login", input, apsPersistedTokenStatusSchema),
    logout: () => request("logout", {}, apsLogoutResultSchema),
    async token(input: ApsTokenRequest) {
      const result = await request("token", input, apsTokenResultSchema);
      // Enroll the bearer in Host redaction before the HTTP or cloud-download boundary uses it.
      readCredential("aps:access", () => result.accessToken);
      return result;
    },
    close() {
      closed = true;
      child?.close();
      child = undefined;
    },
  };
}

export const autodeskCall = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (error) =>
      error instanceof LocalOpError
        ? error
        : new LocalOpError("aps.auth", "Autodesk sign-in could not complete."),
  });
