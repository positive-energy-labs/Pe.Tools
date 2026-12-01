import { Effect } from "effect";
import { HttpEffect, HttpRouter } from "effect/http";
import {
  browserAgentPath,
  browserCommand,
  browserHandoffAction,
  browserHandoffPath,
  browserHandoffRequest,
} from "@pe/agent-contracts/browser";
import { invocationContext } from "@pe/runtime/context";
import { ChatBrowser } from "./chat-browser.ts";
import { requireHostMount } from "./command-registry.ts";
import { originOf } from "./control.ts";

const failed = (status: number, text: string) => Response.json({ isError: true, text }, { status });
const reply = (value: unknown) =>
  Response.json(value, { headers: { "cache-control": "no-store" } });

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
      const context = invocationContext();
      if (
        context?.principal?.kind !== "local" ||
        context.device ||
        context.caller?.kind !== "human" ||
        context.caller.via !== "local"
      )
        return failed(403, "Use this control from chat on the computer with the browser window.");
      try {
        if (request.method === "GET") {
          const parsed = browserHandoffRequest.safeParse(
            Object.fromEntries(new URL(request.url).searchParams),
          );
          if (!parsed.success) return failed(400, "The browser handoff is invalid.");
          return reply(browser.handoffStatus(parsed.data));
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
  }),
);
