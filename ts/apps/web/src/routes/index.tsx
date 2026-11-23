import { createFileRoute } from "@tanstack/react-router";
import { routeFile } from "../shell/route-file";
import { TypedShell } from "../shell/typed-shell";
import { leasedRouteAt } from "../shell/builtin-contributions";

export const Route = createFileRoute("/")({
  ...routeFile("home"),
  component: () => {
    const home = leasedRouteAt("/");
    return home ? <TypedShell module={home.module} fingerprint={home.fingerprint} /> : null;
  },
});
