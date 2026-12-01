import { useSyncExternalStore } from "react";
import { publicRoutes } from "../route/route-discovery";
import { patched, withView, type AdmittedAddressPort } from "../shell/typed-address";
import { subjectCode } from "@pe/agent-contracts";
import type { TypedRoute } from "@pe/web-kernel/route/typed-route";
export function dockChatAddress(
  address: AdmittedAddressPort,
  alongsideTool: () => boolean = () => true,
): AdmittedAddressPort {
  // Fixture pages prohibit host transport; Pea uses the same attach seed as its workbench provider.
  return {
    ownLease: address.ownLease,
    read() {
      const search = new URLSearchParams(address.read());
      if (alongsideTool() && search.has("fixture")) search.set("fixture", "attach");
      return search;
    },
    // A field move never names the fixture: the address keeps its own.
    patch: (fields) => address.patch(fields),
    view: (search) => address.view(search),
    subscribe: (listener) => address.subscribe(listener),
  };
}
export interface HostedRouteProps {
  thread: string;
  visible: boolean;
  target?: string;
  work?: string;
}
/** A hosted Place never reads or writes the outside router address. */
export function hostedRouteAddress(
  route: TypedRoute,
  { thread, target, work }: HostedRouteProps,
): AdmittedAddressPort {
  let search = new URLSearchParams({ thread, target: target ?? "", work: work ?? "" });
  const listeners = new Set<() => void>();
  const retainSubject = () => {
    const subject = route.spec.subject;
    if (work !== undefined && subject && !route.spec.fields[subject.field]?.target)
      search.set(
        subject.field,
        JSON.stringify(
          route.spec.fields[subject.field]!.schema.parse({
            kind: "ids",
            ids: [subjectCode({ keyKind: "workspace", key: work })],
          }),
        ),
      );
  };
  retainSubject();
  const put = (next: URLSearchParams) => {
    const before = search.toString();
    search = next;
    search.set("thread", thread);
    search.set("target", target ?? "");
    search.set("work", work ?? "");
    retainSubject();
    if (search.toString() === before) return;
    for (const listener of listeners) listener();
  };
  return {
    ownLease: true,
    read: () => new URLSearchParams(search),
    patch: (fields) => put(patched(search, fields)),
    view: (next) => put(withView(search, next)),
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
/** The workbench consumes the same registration as chat summaries and recorded exits. */
export function HostedRoute({ route, ...props }: HostedRouteProps & { route: string }) {
  useSyncExternalStore(publicRoutes.subscribe, publicRoutes.revision, publicRoutes.revision);
  return publicRoutes.get(route)?.hosted(props) ?? null;
}
