import { credentialRegistry } from "@pe/host-contracts/credential-read";
import {
  apsLogoutResultSchema,
  apsPersistedTokenStatusSchema,
  apsTokenResultSchema,
} from "@pe/host-contracts/operation-types";
import { trayOwnerArguments } from "./desktop-config.ts";
import type { ApsTokenRequest } from "./local-ops.ts";

import { spawnHostChild } from "@pe/host-internal/host-child";
import { LocalOpError } from "@pe/host-internal/local-error";
import { Effect, Schema } from "effect";
import { createInterface } from "node:readline";
import { resolveDesktopHostConfig, type DesktopHostConfigValue } from "./desktop-config.ts";
import { trayExecutable } from "./installed-tray.ts";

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

function startNativeAuth(
  mode: "serve" | "login",
  config: DesktopHostConfigValue = resolveDesktopHostConfig(),
) {
  const child = spawnHostChild(
    "Autodesk sign-in",
    trayExecutable(config),
    [...trayOwnerArguments(config), "aps", mode],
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
      const input = mode === "login" ? requestBody : { operation, requestBody };
      await new Promise<void>((resolve, reject) =>
        stdin.write(JSON.stringify(input) + "\n", (error) => (error ? reject(error) : resolve())),
      );
      if (mode === "login") stdin.end();
      const next = await replies.next();
      if (next.done) throw Error("Autodesk sign-in process exited");
      return next.value;
    },
    close(cancel = false) {
      stdin.end();
      lines.close();
      stdout.destroy();
      if (cancel) child.kill();
      child.unref();
    },
  };
}

export function makeAutodeskSignIn(start = startNativeAuth) {
  let child: ReturnType<typeof startNativeAuth> | undefined;
  let loginChild: ReturnType<typeof startNativeAuth> | undefined;
  let closed = false;
  let queued = 0;
  let tail = Promise.resolve();
  const closeLogin = (cancel = false) => {
    loginChild?.close(cancel);
    loginChild = undefined;
  };
  const request = async <S extends Schema.Decoder<unknown, never>>(
    operation: Operation,
    schema: S,
    exchange: () => Promise<string>,
    onTransportFailure?: () => void,
  ): Promise<S["Type"]> => {
    const key = `aps.auth.${operation}`;
    if (closed) throw new LocalOpError(key, "Autodesk sign-in is shutting down.", 503);
    let response: typeof reply.Type;
    try {
      response = Schema.decodeUnknownSync(reply)(await exchange());
    } catch {
      onTransportFailure?.();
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
  };
  const enqueue = <S extends Schema.Decoder<unknown, never>>(
    operation: Exclude<Operation, "login">,
    input: ApsTokenRequest,
    schema: S,
  ): Promise<S["Type"]> => {
    if (queued >= 16)
      return Promise.reject(
        new LocalOpError(`aps.auth.${operation}`, "The Autodesk sign-in queue is full.", 503),
      );
    queued++;
    const result = tail.then(() =>
      request(
        operation,
        schema,
        () => {
          child ??= start("serve");
          return child.exchange(operation, input);
        },
        () => {
          child?.close();
          child = undefined;
        },
      ),
    );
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
    status: (input: ApsTokenRequest) => enqueue("status", input, apsPersistedTokenStatusSchema),
    async login(input: ApsTokenRequest) {
      if (loginChild)
        throw new LocalOpError("aps.auth.login", "An Autodesk sign-in is already open.", 409);
      try {
        return await request("login", apsPersistedTokenStatusSchema, () => {
          loginChild = start("login");
          return loginChild.exchange("login", input);
        });
      } finally {
        closeLogin();
      }
    },
    logout: () => enqueue("logout", {}, apsLogoutResultSchema),
    async token(input: ApsTokenRequest) {
      const result = await enqueue("token", input, apsTokenResultSchema);
      // Enroll the bearer in Host redaction before the HTTP or cloud-download boundary uses it.
      credentialRegistry.read("aps:access", () => result.accessToken);
      return result;
    },
    close() {
      closed = true;
      closeLogin(true);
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
