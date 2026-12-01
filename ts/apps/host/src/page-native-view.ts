import { randomBytes, randomUUID } from "node:crypto";
import type { z } from "zod";
import type { peRoutes } from "@pe/mcps/product-catalog";
import type { PageLoad } from "./control.ts";

export const nativeViewHeader = "x-pe-native-view";
type Registration = z.infer<(typeof peRoutes)["page.native-view.register"]["body"]>;

export function nativeViews() {
  const views = new Map<string, NonNullable<PageLoad["view"]>>();
  return {
    register(view: Registration) {
      const credential = randomBytes(32).toString("base64url");
      views.set(credential, { ...view, id: randomUUID() });
      return credential;
    },
    read: (request: Request) => views.get(request.headers.get(nativeViewHeader) ?? ""),
    retire: (request: Request) => views.delete(request.headers.get(nativeViewHeader) ?? ""),
    retireSession(session: string) {
      for (const [credential, view] of views)
        if (view.session === session) views.delete(credential);
    },
  };
}
