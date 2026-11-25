import { requireHostMount } from "./command-registry.ts";
import { Effect } from "effect";
import { HttpEffect, HttpRouter } from "effect/http";
import { servePeRoute } from "@pe/mcps/product-catalog";
import { peRoutes } from "@pe/mcps/product-catalog";
import { invocationContext } from "@pe/runtime/context";
import { DEVICE_COOKIE, type Devices } from "./remote-device.ts";
import { threadHead, refusalHeaders } from "./control.ts";
import { Refused } from "@pe/host-internal/refused";

export const deviceRoutes = (devices: Devices) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      for (const id of [
        "device.list",
        "device.pair",
        "device.revoke",
        "device.bind",
        "device.claim",
        "device.environment",
      ] as const) {
        const { method, path } = peRoutes[id];
        const kind = id === "device.list" || id === "device.environment" ? "Reading" : "Act";
        const route = requireHostMount(method, path, kind);
        yield* router.add(
          route.method,
          route.path,
          HttpEffect.fromWebHandler((request) =>
            servePeRoute(request, async () => {
              try {
                const context = invocationContext();
                if (id === "device.environment")
                  return Response.json({
                    environmentId: devices.list().environmentId,
                    paired: !!context?.device,
                    local: context?.principal?.kind === "local" && !context.device,
                  });
                if (id === "device.list") {
                  const listing = devices.list();
                  return Response.json({
                    ...listing,
                    sessions: listing.sessions.map((session) => {
                      const head = session.thread ? threadHead(session.thread) : null;
                      // The device writes the documents a human added to its bound thread.
                      const writes = !!(
                        head?.targets.some((target) => target.admission !== null) &&
                        !session.revokedAt &&
                        Date.parse(session.expiresAt) > Date.now()
                      );
                      return { ...session, writes };
                    }),
                  });
                }
                if (id === "device.pair")
                  return Response.json(
                    devices.pair(peRoutes[id].body.parse(await request.json()).audience),
                    { headers: { "cache-control": "no-store" } },
                  );
                if (id === "device.claim") {
                  const body = peRoutes[id].body.parse(await request.json());
                  const principal = context?.principal;
                  const transport = principal?.kind === "tailnet" ? "tailnet" : "ssh";
                  const claimed = devices.claim(
                    body.code,
                    body.label,
                    transport,
                    principal?.kind === "tailnet" ? principal.login : undefined,
                  );
                  if (claimed.session.audience === "mcp")
                    return Response.json(claimed, { headers: { "cache-control": "no-store" } });
                  return Response.json(
                    { environmentId: claimed.environmentId, session: claimed.session },
                    {
                      headers: {
                        "set-cookie": `${DEVICE_COOKIE}=${claimed.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${new URL(request.url).protocol === "https:" || principal?.kind === "tailnet" ? "; Secure" : ""}`,
                        "cache-control": "no-store",
                      },
                    },
                  );
                }
                const sessionId = decodeURIComponent(
                  new URL(request.url).pathname.split("/").at(-1)!,
                );
                if (id === "device.revoke") devices.revoke(sessionId);
                else {
                  const { thread } = peRoutes["device.bind"].body.parse(await request.json());
                  if (thread && !threadHead(thread))
                    throw new Refused({
                      code: "device.pairing",
                      door: route.path,
                      reason:
                        "Choose an existing thread. The documents a human added to it are the only write authority.",
                    });
                  devices.bind(sessionId, thread);
                }
                return Response.json({ ok: true });
              } catch (error) {
                if (!(error instanceof Refused)) throw error;
                return Response.json(
                  {
                    error: {
                      code: error.refusal.code,
                      message: error.refusal.reason,
                      details: error.refusal,
                    },
                  },
                  { status: 403, headers: refusalHeaders(error.refusal.code) },
                );
              }
            }),
          ),
        );
      }
    }),
  );
