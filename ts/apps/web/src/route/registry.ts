/// <reference path="./source-closure.d.ts" />
import { workFingerprintSchema, type RouteFingerprint } from "@pe/agent-contracts";
import { closureSchema } from "./builtin-closure.ts";
import type { TypedRoute } from "@pe/web-kernel/route/typed-route";

/**
 * The web's builtin route declarations, discovered (ADR 0035 rule 4): Vite expands both globs at
 * build and test time, so a route directory joins by holding a `route.ts`, here or as a product's
 * `web` folder (`ts/products/<product>/web`, ADR 0046). The host's registry is the generated
 * `apps/host/src/routes.generated.ts`; this file never reaches a `host.ts`.
 *
 * This is static declaration metadata only (labels, decoding, fingerprints). It is NOT an
 * executable lookup: a declaration becomes executable only by leasing through
 * shell/builtin-contributions (`leasedRouteAt`), so a withdrawn route is never executable (S6).
 */
// Literal globs mirror routeFolderCandidates in ts/apps/web/route-startup.ts.
const declarations = import.meta.glob<{
  module: TypedRoute;
  router?: { dock?: Dock };
}>(
  [
    "../*/route.ts",
    "../*/routes/*/route.ts",
    "../../../../products/*/web/route.ts",
    "../../../../products/*/web/routes/*/route.ts",
  ],
  { eager: true },
);
const closures = import.meta.glob<unknown>(
  [
    "../*/source-closure.generated.json",
    "../*/routes/*/source-closure.generated.json",
    "../../../../products/*/web/source-closure.generated.json",
    "../../../../products/*/web/routes/*/source-closure.generated.json",
  ],
  {
    eager: true,
    import: "default",
  },
);

/** The dock holds its route's one shown pane at `floor`, opens at `size` and grows toward `upTo` (px). */
export interface Dock {
  readonly floor: number;
  readonly size: number;
  readonly upTo: number;
}

export interface WebRoute {
  readonly key: string;
  readonly module: TypedRoute;
  /** The dock draws this route; its address renders nothing. */
  readonly dock: Dock | null;
  /** The Work fingerprint this build mounts the route under: its builtin closure's. */
  readonly fingerprint: RouteFingerprint;
}

export const routeRegistry: Readonly<Record<string, WebRoute>> = Object.fromEntries(
  Object.entries(declarations).map(([path, { module, router }]) => {
    const closure = closures[path.replace(/route\.ts$/, "source-closure.generated.json")];
    if (!closure) throw Error(`${module.data.key} has no builtin closure: run codegen:routes`);
    const key = module.data.key;
    return [
      key,
      {
        key,
        module,
        dock: router?.dock ?? null,
        fingerprint: workFingerprintSchema.parse(
          `builtin-closure:${closureSchema.parse(closure).fingerprint}`,
        ),
      },
    ];
  }),
);
