import type { ProofHost } from "../src/host.ts";
import { withRevit } from "../src/with-revit.ts";

export async function typed(host: ProofHost) {
  const plans = await host.run("rooms.plans", {});
  const view: string = plans.levels[0]!.views[0]!.view;
  const house = await host.run("rooms.house", {});
  const row = house.rooms[0]!;
  await host.stage("rooms.draw", {
    view,
    name: "Hall",
    loops: [
      [
        [0, 0],
        [1, 0],
        [1, 1],
      ],
    ],
  });
  await host.run("rooms.match", { room: row.subject, parts: [{ id: "x" }], saw: row.matchSaw });
  const report = await host.run("loads.report", { path: "x" });
  const sha: string = report.source.sha256;
  await host.run("project.home.set", { path: "Projects/x" });
  // @ts-expect-error a misspelled key is refused by the compiler
  await host.run("rooms.hose", {});
  // @ts-expect-error a wrong field is refused by the compiler
  await host.run("loads.report", { file: sha });
  // @ts-expect-error only a staged command can be staged
  await host.stage("rooms.match", {});
}

export const proof = withRevit(
  { year: 2026, model: "project-a", screen: true, host: { web: true } },
  async ({ host, peer, page, script, doc, revit, shared, evidence, signal }) => {
    const { title } = await script<{ title: string }>("Result(new { title = doc.Title });");
    const theirs = await (await peer()).run("loads.report", { path: title });
    await (await page("/rooms")).click({ role: "button", name: theirs.source.sha256 });
    await host.run("rooms.house", {});
    await revit.client.saveDocument({ documentKeyId: doc.key, mode: "in-place" }, { signal });
    return void [shared, evidence, revit.pid, revit.match.action, doc.path, doc.fence];
  },
);
