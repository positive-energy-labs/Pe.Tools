import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { HttpServer } from "effect/http";
import { NetAddress } from "effect/net";
import { documentKeyCodec, pageKeyOf } from "@pe/agent-contracts";
import { stateTree } from "@pe/host-contracts/service-identity";
import { expect, test } from "vite-plus/test";
import { projectFixture } from "./project-home-fixture.ts";
import { PageDoors, pageDoorsLive, pagesRoute } from "../src/pages-route.ts";
import { createPeRoutes, peCoreRoutes } from "../src/pe-routes.ts";
import { fileRouteDocumentStore } from "../src/route-document-store.ts";

test("interleaved Project Page requests keep their own target Reading scopes", async () => {
  const other = {
    key: documentKeyCodec.decode("C:/other.rvt"),
    openId: "other-open",
    title: "Other",
    isActive: false,
    isFamilyDocument: false,
    address: null,
    projectHome: "Projects/Other",
  };
  const f = await projectFixture(
    false,
    (root) => {
      const store = fileRouteDocumentStore(stateTree(root).directory("work"));
      const resources = Effect.map(PageDoors, ({ observe }) =>
        peCoreRoutes(
          createPeRoutes({ registrations: [], store, observePageTarget: observe }),
          async () => ({}),
        ),
      );
      return Layer.merge(
        pagesRoute(),
        Layer.unwrap(resources).pipe(Layer.provide(pageDoorsLive)),
      ).pipe(
        Layer.provide(
          Layer.succeed(
            HttpServer.HttpServer,
            HttpServer.make({
              address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 0),
              serve: () => Effect.void,
            }),
          ),
        ),
      );
    },
    [other],
  );
  const projects = [f.project, join(f.project, "..", "..", "Other", "Pe.Tools")];
  const pages = await Promise.all(
    projects.map(async (home, i) => {
      const slug = `project-${i}`;
      await mkdir(join(home, "Pages", slug), { recursive: true });
      await writeFile(join(home, "pe-home.json"), '{"tier":"project"}');
      await writeFile(join(home, "Pages", slug, "index.html"), `<title>${slug}</title>`);
      const query = new URLSearchParams({
        target: i ? other.key : f.target.key,
        session: f.session,
      });
      return { slug, href: `http://fixture/pages/${slug}/?${query}` };
    }),
  );
  for (const { slug, href } of pages)
    expect(await (await f.request(new Request(href))).text(), href).toContain(
      `<title>${slug}</title>`,
    );
  const frame = async (slug: string, source: (typeof pages)[number]) => {
    const keys = JSON.stringify([{ kind: "page-target", slug }]);
    const response = await f.request(
      new Request(
        `http://fixture/pe/resources?${new URLSearchParams({ keys, target: other.key })}`,
        { headers: { referer: source.href } },
      ),
      { kind: "page", page: pageKeyOf(source.slug)! },
    );
    if (!response.ok) throw Error(await response.text());
    const reader = response.body!.getReader();
    try {
      return JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(6));
    } finally {
      await reader.cancel();
    }
  };
  const [a, b] = pages;
  expect.soft(await frame(a!.slug, a!)).toMatchObject({ kind: "snapshot" });
  expect.soft(await frame(b!.slug, b!)).toMatchObject({ kind: "snapshot" });
  expect(await frame(b!.slug, a!)).toMatchObject({ kind: "failure" });
});
