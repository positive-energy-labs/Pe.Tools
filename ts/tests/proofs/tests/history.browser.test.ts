import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { prove } from "../src/outcome.ts";
import { openCrossing, seededHost, timeless } from "./crossing.ts";

type Ref = { id: string; revision: number };
interface Seed {
  document: string;
  fan: string;
  place: string;
  point: string;
  pin: { id: string };
  alternatives: Record<"A" | "B", Ref>;
  syncs: Record<"s1" | "s2" | "s3" | "s4", string>;
  observations: { obs9: string };
  crossing: number[][];
  obstruction: string;
  missed: string;
}
type Side = { kind: string; pointId?: string; alternativeId?: string; revision?: number };

const words = (value: unknown) => {
  const said = typeof value === "object" ? JSON.stringify(value ?? "blank") : String(value);
  return said === "{}" ? "empty" : said.replace(/^"blank"$|^undefined$/, "blank");
};
const verdictOf = (value: any) => value?.verdict ?? value?.answer?.verdict;
const sideKey = (s: Side) => [s.kind, s.pointId, s.alternativeId, s.revision].join(" ");
const link = (name: string | RegExp) => ({ role: "link", name });
const button = (name: string | RegExp) => ({ role: "button", name });

test(
  "history: a point keeps its numbers beside today's, compares as Pea compares, and outlives a lost cache",
  prove(
    async (scope) => {
      const world = await seededHost<Seed>(scope, "j10-seed.ts", ({ root }) => ({ args: [root] }));
      return { world, page: await openCrossing(`${world.host.url}/`, scope) };
    },
    async ({ world, page }) => {
      const { seed, ask, pea } = world;
      const { document: model, point, syncs } = seed;
      const { A, B } = seed.alternatives;
      const fanPath = ["equipmentFlows", seed.fan];
      const atPoint: Side = { kind: "point", pointId: point };
      const inDesign = ({ id: alternativeId, revision }: Ref): Side => {
        return { kind: "alternative", alternativeId, revision };
      };
      const compare = (left: Side, right: Side, more = {}) =>
        ask("decision.compare", { document: model, left, right, ...more });
      const timeline = { body: { read: "shell.timeline", args: { document: model } } };
      const events = async (): Promise<any[]> =>
        (await pea("http:reads.value", timeline)).value.events;
      const choose = async (trigger: string | RegExp, item: RegExp) => {
        await page.click(button(trigger));
        await page.click({ role: "menuitem", name: item });
      };
      const sideValue = (route: string, path: string[]) =>
        page.attribute(
          `[data-side-panel] [data-side-work="${route}"] [data-path='${JSON.stringify(path)}']`,
          "data-value",
        );
      const openHistory = async (kind: "point" | "live") => {
        await page.click(button("History"));
        await page.shown("[data-side-panel]", "data-side-panel", kind);
        return page.until("the fan's airflow in History", () => sideValue("fans", fanPath));
      };
      const offlineAnswer = async () => {
        await page.click(button("Sweep this crossing offline at this point"));
        const told = await page.shown("[data-offline-answer]", "data-offline-answer");
        return timeless(JSON.parse(told));
      };
      const pointAddress = () =>
        `${world.host.url}/fans?place=${seed.place}&target=${encodeURIComponent(model)}&at=${point}`;
      const mark = (id: string) => `[data-timeline="mark"][data-source="${id}"] button`;

      const compared = async (left: Side, right: Side) => {
        const web = await page.until("the comparison", async () => {
          expect(await page.texts("[data-compare-error]")).toEqual([]);
          const asked = await page.attribute("[data-compare-request]", "data-compare-request");
          const told = await page.attribute("[data-compare-result]", "data-compare-result");
          if (!asked || !told) return false;
          const request = JSON.parse(asked);
          const ends = [request.left, request.right].map(sideKey).join();
          return (
            ends === [left, right].map(sideKey).join() && { request, result: JSON.parse(told) }
          );
        });
        const told = await ask("decision.compare", web.request);
        expect(timeless(web.result), "the page shows Pea's own answer").toEqual(timeless(told));
        const rows = await page.tab.evaluate(() =>
          [...document.querySelectorAll("tr[data-path], [data-measure]")].map((row) => {
            const side = (name: string) =>
              row.querySelector<HTMLElement>(`[data-side="${name}"]`)?.innerText ?? "";
            const route = row.closest("[data-compare-work]")?.getAttribute("data-compare-work");
            const measure = row.getAttribute("data-measure");
            const subject = row.getAttribute(measure ? "data-subject" : "data-path");
            return {
              of: `${measure ?? route} ${subject}`,
              left: side("left"),
              right: side("right"),
              change: row.getAttribute("data-change"),
            };
          }),
        );
        const row = (of: string) => {
          expect(rows.map((r) => r.of)).toContain(of);
          return rows.find((r) => r.of === of)!;
        };
        for (const { key, changed } of told.diff.workChanges)
          for (const { path, left, right } of changed) {
            const edit = path.indexOf("edit");
            if (edit >= 0 && path[edit + 1] !== "value") continue;
            const cell = edit < 0 ? path : path.slice(0, edit);
            const drawn = row(`${key.route} ${JSON.stringify(cell)}`);
            expect(drawn.change).toBe("changed");
            expect(drawn.left.slice(0, words(left).length)).toBe(words(left));
            expect(drawn.right.slice(0, words(right).length)).toBe(words(right));
          }
        for (const { kind, subject, left, right } of told.diff.measurementChanges) {
          const drawn = row(`${kind} ${subject}`);
          expect(drawn.left).toContain(verdictOf(left) ?? "");
          expect(drawn.right).toContain(verdictOf(right) ?? "");
        }
        return { result: timeless(told), rows, fan: () => row(`fans ${JSON.stringify(fanPath)}`) };
      };

      await page.goto(`${world.host.url}/fans?place=${seed.place}`);
      await page.click(button("Document history"));
      await page.shown(mark(B.id), "aria-label");
      const times = await page.tab.evaluate(() =>
        [...document.querySelectorAll<HTMLTimeElement>('[data-timeline="mark"] time')].map((time) =>
          Date.parse(time.dateTime),
        ),
      );
      expect(times.length).toBeGreaterThan(1);
      expect(times, "newest first").toEqual(times.toSorted((a, b) => b - a));
      await page.click(mark(B.id));
      const detail = `[data-alternative-detail="${B.id}"]`;
      const [work] = await page.until("B's work", async () => {
        const said = await page.texts(`${detail} [data-alternative-work]`);
        return said[0] && said;
      });
      const evidence = await page.texts(`${detail} [data-evidence]`);
      const recorded = await events();
      const fork = recorded.find((e) => e.kind === "alternative-fork" && e.target?.id === B.id);
      expect(evidence).toEqual(fork.target.evidence.map((e: any) => e.text));
      const blocked = fork.target.evidence.find((e: any) => e.kind === "blocked-crossing");
      expect(blocked.text).toContain(seed.obstruction);
      const forked = await compare(atPoint, inDesign({ ...B, revision: fork.target.revision }));
      const changes = forked.diff.workChanges.flatMap((c: any) => c.changed);
      if (!changes.length) expect(work).toContain("Same Work as its base point");
      for (const { left, right } of changes)
        expect(work).toMatch(new RegExp(`: ${words(left)}[^:]* → ${words(right)}`));
      const revised = await compare(atPoint, inDesign(B));
      const ducts = revised.diff.workChanges.find((c: any) => c.key.route === "duct-systems");
      expect(ducts.changed.map((c: any) => [c.left, c.right])).toEqual([[1200, 900]]);

      await page.press("Escape");
      await page.click('[data-timeline="mark"][data-event="history-point"] a');
      await page.until("the point's address", async () =>
        (await page.read()).url.includes(`at=${point}`),
      );
      expect(await openHistory("point")).toBe("400 cfm");
      expect(await sideValue("duct-systems", ["velocitySupplyFpm"])).toBe("1200 fpm");
      const [panel] = await page.texts("[data-side-panel]");
      expect(panel, "no live value under the point").not.toContain("999");
      expect(panel).toMatch(/read-only/);
      const offline = await offlineAnswer();
      const clearance = { polyline: seed.crossing, widthFt: 0.5, heightFt: 0.5, clearanceFt: 0 };
      const replay = await compare(atPoint, atPoint, {
        question: { kind: "clearance", clearance },
      });
      expect(offline).toEqual(timeless(replay.left.spatialAnswer));
      expect(offline).toMatchObject({
        answer: { verdict: "full-blocked" },
        provenance: { observationId: seed.observations.obs9 },
      });

      await page.type({ role: "textbox", name: "Alternative name" }, "C");
      await page.click(button("Fork alternative from this point"));
      await page.until("C in the list", async () =>
        (await page.attribute("[data-forked]", "data-forked"))?.includes('"C"'),
      );
      const { alternatives } = await ask("alternatives.list", { document: model });
      expect(alternatives.find((a: any) => a.name === "C")).toMatchObject({ basePointId: point });

      await page.click(link("Open crossing"));
      const crossing = await page.drawn();
      const { pin } = await pea("http:space.pin-read", { params: { id: seed.pin.id } });
      expect(pin.measurement.verdict).toBe("full-blocked");
      expect(crossing).toMatchObject({
        scene: pin.scene,
        measurement: { verdict: "full-blocked" },
      });
      expect(crossing.body).toContain(seed.obstruction);

      await page.goto(pointAddress());
      await openHistory("point");
      await page.click(link(/^Compare with today/));
      const today = await compared(atPoint, { kind: "live" });
      expect(today.fan()).toMatchObject({ left: "400 cfm", right: "999 cfm" });
      await choose(/^Left side:/, /^Alternative A · r1/);
      await compared(inDesign(A), { kind: "live" });
      await choose(/^Right side:/, /^Alternative B · r1/);
      await compared(inDesign(A), inDesign(B));
      await choose("Offline spatial check", /^Sweep UniqueId:duct-uid-202/);
      await page.shown('[data-measure="spatial"]', "data-subject");
      const designs = await compared(inDesign(A), inDesign(B));
      expect(designs.fan()).toMatchObject({ left: "650 cfm", right: "400 cfm" });
      const spatial = designs.result.diff.measurementChanges.find((m: any) => m.kind === "spatial");
      expect(verdictOf(spatial.left)).toBe("full-blocked");
      expect(verdictOf(spatial.right)).toBe("full-blocked");
      const compareAddress = new URL((await page.read()).url);
      await choose(/^Left side:/, /^Alternative B · r1/);
      await compared(inDesign(B), inDesign(B));
      await choose(/^Right side:/, /^History point/);
      const { rows } = await compared(inDesign(B), atPoint);
      expect(rows.some((r) => r.of.startsWith("rehearsal "))).toBe(false);

      await page.click(button("Return to live"));
      await page.until("live Fans", async () => {
        const { pathname, searchParams } = new URL((await page.read()).url);
        return pathname === "/fans" && !searchParams.has("at") && !searchParams.has("compare");
      });
      const reach = async (id: string, impact: string) => {
        await page.click(mark(id));
        await page.click(button("Check which designs this sync reaches"));
        await page.shown("[data-sync-impact]", "data-sync-impact", impact);
      };
      await page.click(button("Document history"));
      await reach(syncs.s2, "compared");
      const label = (id: string) => page.attribute(mark(id), "aria-label");
      expect(await label(syncs.s3)).toMatch(/same content as the previous capture/);
      expect(await label(syncs.s4)).toMatch(/gap · capture failed/);
      const pair = { before: syncs.s1, after: syncs.s2, document: model };
      const { affectedAlternatives } = await ask("document.sync.impact", pair);
      expect(affectedAlternatives.map((a: any) => a.alternative.name)).toEqual(["A"]);
      const reason: string = affectedAlternatives[0].findings[0].reason;
      expect((await page.texts('[data-impact-affected="A"]'))[0]).toContain(reason);
      const elsewhere = { ...pair, document: "doc:central-local-3" };
      const foreign = await pea("document.sync.impact", elsewhere);
      expect(foreign).toMatchObject({ kind: "refused", code: "selection.document-mismatch" });
      expect(foreign.reason).toMatch(/doc:central-local-3 has no sync of that central/);
      await page.press("Escape");
      await reach(syncs.s4, "gap");
      expect((await page.texts(`[data-sync-detail="${syncs.s4}"]`))[0]).toContain(seed.missed);
      await page.press("Escape");
      expect(await openHistory("live")).toBe("999 cfm");

      const kept = await events();
      expect(kept.some((e) => e.kind === "work-edit" && e.actor?.kind === "human")).toBe(true);
      await page.goto("about:blank");
      await world.restart(() => {
        const { state } = world.host.paths;
        const files = readdirSync(state, { recursive: true, encoding: "utf8" });
        const lost = files.filter((name) => /(^|[\\/])cache$/.test(name));
        const hostCache = lost.find((name) => existsSync(join(state, name, "cache.db")));
        expect(readdirSync(join(state, hostCache!))).toContain("disposable");
        for (const name of lost) rmSync(join(state, name), { recursive: true, force: true });
        expect(existsSync(join(state, hostCache!, "../pe.db"))).toBe(true);
      });
      expect(await events(), "events and authors survive").toEqual(kept);
      await page.goto(`${world.host.url}${compareAddress.pathname}${compareAddress.search}`);
      expect((await compared(inDesign(A), inDesign(B))).result).toEqual(designs.result);
      await page.goto(pointAddress());
      expect(await openHistory("point")).toBe("400 cfm");
      expect(await offlineAnswer()).toEqual(offline);
      await page.goto(`${world.host.url}/crossing?pin=${seed.pin.id}`);
      const redrawn = await page.drawn();
      expect(redrawn.scene).toBe(pin.scene);
      expect(redrawn.measurement).toEqual(crossing.measurement);
    },
  ),
);
