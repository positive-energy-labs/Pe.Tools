import { requireHostMount } from "./command-registry.ts";
import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import { HttpEffect, HttpRouter } from "effect/http";
import { z } from "zod";
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import { generatedJsonSchema } from "@pe/host-contracts/native-schemas";

const json = (value: unknown, status = 200) => Response.json(value, { status });
const fixtureSeed = z.object({
  route: z.string().min(1),
  responses: z.record(z.string(), z.unknown()),
});

/** A catalog example is data, never an alternate implementation of an operation. */
function demo(seed: z.infer<typeof fixtureSeed>) {
  const id = `fixture-${randomUUID()}`;
  const description = { id, base: `/demo/instances/${id}`, route: seed.route, simulated: true };
  const catalog = new Map<string, (typeof hostOpCatalog)[number]>(
    hostOpCatalog.map((op) => [op.key, op]),
  );
  const values = new Map(
    Object.entries(seed.responses).map(([key, example]) => {
      const entry = catalog.get(key);
      if (!entry) throw Error(`Fixture example is not in the catalog: ${key}`);
      if (entry.effect === "ModelWrite")
        throw Error(`Fixture cannot execute a model write: ${key}`);
      const schema = entry.responseSchemaJson
        ? generatedJsonSchema(JSON.parse(entry.responseSchemaJson))
        : null;
      const value =
        example && typeof example === "object" && "fixtureSelect" in example
          ? example
          : schema
            ? schema.parse(example)
            : example;
      return [key, { schema, value }] as const;
    }),
  );
  const read = (key: string, page?: unknown) => {
    const entry = values.get(key);
    if (!entry) throw Error(`Fixture has no response example: ${key}`);
    const { schema } = entry;
    let { value } = entry;
    if (value && typeof value === "object" && "fixtureSelect" in value) {
      const {
        fields,
        values: choices,
        fallback,
      } = value.fixtureSelect as {
        fields: string[];
        values: Record<string, unknown>;
        fallback: unknown;
      };
      value =
        choices[JSON.stringify(fields.map((field) => (page as Record<string, unknown>)[field]))] ??
        fallback;
    }
    return schema ? schema.parse(value) : value;
  };
  return { description, read };
}

/** Supplied catalog responses only. No disk, SDK, native writes, or simulated model engine. */
export function demoRoutes() {
  return HttpRouter.use((router) =>
    Effect.gen(function* () {
      const demos = new Map<string, ReturnType<typeof demo>>();
      yield* Effect.addFinalizer(() => Effect.sync(() => demos.clear()));
      const handler = HttpEffect.fromWebHandler(async (request) => {
        try {
          const { pathname } = new URL(request.url);
          if (pathname === "/demo/instances" && request.method === "POST") {
            const body = (await request.json()) as { seed?: unknown };
            if (typeof body.seed !== "string") throw Error("Encoded DemoSeed is required");
            const instance = demo(fixtureSeed.parse(JSON.parse(body.seed)));
            demos.set(instance.description.id, instance);
            return json(instance.description);
          }
          const match = /^\/demo\/instances\/([^/]+)(\/.*)?$/.exec(pathname);
          const id = match?.[1];
          const path = match?.[2];
          if (id && !path && request.method === "DELETE") {
            demos.delete(id);
            return json({ retired: id });
          }
          const instance = id && demos.get(id);
          if (!instance) return json({ error: "Unknown isolated demo instance" }, 404);
          if (!path || path === "/description") return json(instance.description);
          if (path !== "/call" || request.method !== "POST")
            return json({ error: "Fixture serves catalog reads through POST /call only" }, 404);
          const { key } = (await request.json()) as { key: string };
          if (!demos.has(id)) return json({ error: "Fixture instance retired" }, 410);
          return json(instance.read(key));
        } catch (error) {
          // effect-edge: island, phase 5
          await Effect.runPromise(Effect.logError("Fixture request refused", error));
          return json({ error: String(error) }, 409);
        }
      });
      yield* router.add(...requireHostMount("*", "/demo/instances/*", "Act").address, handler);
    }),
  );
}
