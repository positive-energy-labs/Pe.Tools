import { Effect, Schema } from "effect";
import { HttpEffect, HttpRouter, HttpServerResponse } from "effect/http";
import {
  browserAgentPath,
  browserCommand,
  browserHandbackPath,
  browserHandoffAction,
  browserHandoffLookup,
  browserHandoffPath,
  browserHandoffRequest,
  browserSignOutPath,
} from "@pe/agent-contracts/browser";
import { SessionRef, type AgentHandle } from "@pe/agent-contracts/pea-session";
import { invocationContext } from "@pe/runtime/context";
import { ChatBrowser } from "./chat-browser.ts";
import { requireHostMount } from "./command-registry.ts";
import { originOf } from "./control.ts";
import { LocalBrowserSend } from "./run-registry.ts";

const failed = (status: number, text: string) => Response.json({ isError: true, text }, { status });
const reply = (value: unknown) =>
  Response.json(value, { headers: { "cache-control": "no-store" } });
function localPerson() {
  const context = invocationContext();
  return (
    context?.principal?.kind === "local" &&
    !context.device &&
    context.caller?.kind === "human" &&
    context.caller.via === "local"
  );
}

export const chatBrowserRoutes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const browser = yield* ChatBrowser;
    yield* router.add(
      ...requireHostMount("POST", browserAgentPath, "Command").address,
      HttpEffect.fromWebHandler(async (request) => {
        const context = invocationContext();
        if (
          context?.principal?.kind !== "local" ||
          context.device ||
          context.caller?.kind !== "pea"
        )
          return failed(403, "This browser belongs to a local Pea turn.");
        const parsed = browserCommand.safeParse(await request.json().catch(() => undefined));
        if (!parsed.success) return failed(400, "The browser command is invalid.");
        return reply(await browser.agent(originOf(context.caller), parsed.data));
      }),
    );
    const handoff = HttpEffect.fromWebHandler(async (request) => {
      if (!localPerson()) {
        const context = invocationContext();
        if (
          request.method === "GET" &&
          context?.principal?.kind === "local" &&
          !context.device &&
          context.caller?.kind === "anonymous"
        )
          return Response.json(
            { error: { code: "context.missing" } },
            {
              status: 403,
              headers: { "cache-control": "no-store" },
            },
          );
        return failed(403, "Use this control from chat on the computer with the browser window.");
      }
      try {
        if (request.method === "GET") {
          const parsed = browserHandoffLookup.safeParse(
            Object.fromEntries(new URL(request.url).searchParams),
          );
          if (!parsed.success) return failed(400, "The browser handoff is invalid.");
          return reply(await browser.handoffStatus(parsed.data));
        }
        const parsed = browserHandoffAction.safeParse(await request.json().catch(() => undefined));
        if (!parsed.success) return failed(400, "The browser handoff action is invalid.");
        return reply(await browser.human(parsed.data));
      } catch {
        return failed(
          409,
          "Pea could not complete the browser handoff. Check the window and try again.",
        );
      }
    });
    yield* router.add(...requireHostMount("GET", browserHandoffPath, "Reading").address, handoff);
    yield* router.add(...requireHostMount("POST", browserHandoffPath, "Act").address, handoff);
    yield* router.add(
      ...requireHostMount("POST", browserSignOutPath, "Act").address,
      HttpEffect.fromWebHandler(async () => {
        if (!localPerson())
          return Response.json(
            { ok: false, text: "Sign out on the computer with Pea’s browser." },
            { status: 403 },
          );
        return reply(await browser.signOut());
      }),
    );
  }),
);

export const addBrowserHandback = Effect.fn("Browser.handbackRoute")(function* (
  router: HttpRouter.HttpRouter,
  send: AgentHandle["send"] | undefined,
) {
  const browser = yield* ChatBrowser;
  yield* router.add(...requireHostMount("POST", browserHandbackPath, "Act").address, (request) =>
    Effect.gen(function* () {
      const fail = (status: number, text: string) =>
        HttpServerResponse.jsonUnsafe({ text }, { status });
      if (!localPerson())
        return fail(403, "Hand back the browser from the computer with the window.");
      if (!send) return fail(503, "Pea is unavailable. Try again when it is ready.");
      const body = yield* Effect.orElseSucceed(request.json, () => undefined);
      const parsed = browserHandoffRequest.safeParse(body);
      if (!parsed.success) return fail(400, "The browser handoff is invalid.");
      const { thread, handoff } = parsed.data;
      const session = Schema.decodeUnknownSync(SessionRef)(thread);
      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const settle = browser.prepareHandback(parsed.data);
          if (!settle) return fail(409, "The browser can’t be handed back right now.");
          const outcome = yield* send({
            session,
            delivery: { kind: "send" },
            draftRevision: handoff,
            text: "I handed the browser back to you. Please continue.",
            attachments: [],
            context: {},
          }).pipe(
            Effect.provideService(LocalBrowserSend, { handoff }),
            Effect.map((outcome) => ({ outcome, state: settle(outcome.ok) })),
            Effect.ensuring(Effect.sync(() => settle(false))),
          );
          return outcome.outcome.ok
            ? HttpServerResponse.jsonUnsafe(outcome.state)
            : fail(409, outcome.outcome.detail);
        }),
      );
    }),
  );
});
