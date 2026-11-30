import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { HttpServer } from "effect/http";
import { NetAddress } from "effect/net";
import { documentKeyCodec, pageKeyOf, readingKey, type ReadingRequest } from "@pe/agent-contracts";
import { stateTree } from "@pe/host-contracts/service-identity";
import { expect, test } from "vite-plus/test";
import { projectFixture } from "./project-home-fixture.ts";
import { PageDoors, pageDoorsLive, pagesRoute } from "../src/pages-route.ts";
import { createPeRoutes, peCoreRoutes } from "../src/pe-routes.ts";
import { fileRouteDocumentStore } from "../src/route-document-store.ts";

test("Project Page target Readings use the scope of each subscription", async () => {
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

  const bindReferrer = async (href: string) => {
    const response = await f.request(
      new Request(href, { headers: { "sec-fetch-dest": "document" } }),
    );
    expect(response.status).toBe(302);
    return new URL(response.headers.get("location")!, href).href;
  };
  const pod = join(projects[1]!, "Pods", "scope-review");
  const slug = "scope-review--tour";
  await mkdir(join(pod, "pages", "tour"), { recursive: true });
  await writeFile(join(pod, "pod.json"), '{"id":"scope-review"}');
  await writeFile(join(pod, "pages", "tour", "index.html"), "<title>Scoped Pod</title>");
  const podHref = new URL(b!.href);
  podHref.pathname = `/pages/${slug}/`;
  const [fromA, fromB] = await Promise.all([bindReferrer(a!.href), bindReferrer(podHref.href)]);
  const key = { kind: "page-target", slug } as const;
  const open = (query: URLSearchParams, from: string) =>
    f.request(new Request(`http://fixture/pe/resources?${query}`, { headers: { referer: from } }));
  const frameFrom = async (reader: ReadableStreamDefaultReader<Uint8Array>) =>
    JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(6));
  const unbound = {
    kind: "snapshot",
    value: { page: pageKeyOf(slug), binding: { kind: "none" }, document: null },
  };
  const direct = await open(new URLSearchParams({ keys: JSON.stringify([key]) }), fromB);
  expect(direct.status).toBe(200);
  const directReader = direct.body!.getReader();
  try {
    expect(await frameFrom(directReader)).toMatchObject(unbound);
  } finally {
    await directReader.cancel();
  }

  const connection = "before-spa-navigation";
  const subscribe = async (referer: string, remove: string[] = [], add: ReadingRequest = key) => {
    const added = await f.request(
      new Request(`http://fixture/pe/resource-subscriptions?connection=${connection}`, {
        method: "POST",
        headers: { referer, "content-type": "application/json" },
        body: JSON.stringify({ add: [add], remove }),
      }),
    );
    expect(added.status, await added.text()).toBe(200);
  };
  const shared = await open(new URLSearchParams({ connection }), fromA);
  expect(shared.status).toBe(200);
  const reader = shared.body!.getReader();
  try {
    expect(new TextDecoder().decode((await reader.read()).value)).toContain(": open");
    await subscribe(fromB);
    expect.soft(await frameFrom(reader)).toMatchObject(unbound);
    await subscribe(fromA, [readingKey(key)]);
    expect(await frameFrom(reader)).toMatchObject({ kind: "failure" });
    const foreign = new URL(fromB);
    foreign.hostname = "foreign";
    await subscribe(foreign.href, [readingKey(key)]);
    expect(await frameFrom(reader)).toMatchObject({ kind: "failure" });
    const old = { ...key, opening: { target: f.target.key, session: f.session } };
    const scoped = { ...key, opening: { target: other.key, session: f.session } };
    await subscribe(fromB, [readingKey(key)], old);
    expect(await frameFrom(reader)).toMatchObject({
      kind: "failure",
      key: readingKey(old),
      error: "The Page subscription does not match the current Bind opening.",
    });
    await subscribe(fromB, [readingKey(old)], scoped);
    expect(await frameFrom(reader)).toMatchObject({ ...unbound, key: readingKey(scoped) });
  } finally {
    await reader.cancel();
  }
});
