import { randomBytes, randomUUID } from "node:crypto";
import type { z } from "zod";
import type { peRoutes } from "@pe/product-catalog/catalog";

const nativeViewHeader = "x-pe-native-view";
type Registration = z.infer<(typeof peRoutes)["page.native-view.register"]["body"]>;
type View = Registration & { id: string };

export function nativeViews() {
  const views = new Map<string, View>();
  const retire = (credential: string) => views.delete(credential);
  return {
    register(view: Registration) {
      if (view.surface === "revit-pane") {
        for (const [credential, old] of views) {
          if (old.session === view.session && old.surface === view.surface) retire(credential);
        }
      }
      const credential = randomBytes(32).toString("base64url");
      views.set(credential, { ...view, id: randomUUID() });
      return credential;
    },
    read: (request: Request) => views.get(request.headers.get(nativeViewHeader) ?? ""),
    retire: (request: Request) => retire(request.headers.get(nativeViewHeader) ?? ""),
    retireSession(session: string) {
      for (const [credential, view] of views) if (view.session === session) retire(credential);
    },
  };
}
export type NativeViews = ReturnType<typeof nativeViews>;
