import { expect, test } from "vite-plus/test";
import { prove } from "../src/outcome.ts";
import { openCrossing, PROFILE, sceneFile, seededHost, timeless, within } from "./crossing.ts";

interface Seed {
  document: string;
  observationIds: string[];
  basis: { key: string };
  alternatives: Record<"A" | "B", { id: string; revision: number }>;
}
interface Obstruction {
  subject: { subjectUniqueId: string; placement: { linkUniqueId?: string | null } };
  handle?: { proposal?: string | null };
}
const named = (answer: { obstructions?: Obstruction[] }) =>
  (answer.obstructions ?? []).map(
    ({ subject, handle }) =>
      `${subject.subjectUniqueId}@${subject.placement.linkUniqueId ?? "host"} ${handle?.proposal ?? "observed"}`,
  );

test(
  "alternatives: a proposed design is drawn, swept as Pea sweeps it, kept in the address and never pinned",
  prove(
    async (scope) => {
      const world = await seededHost<Seed>(scope, "j8-seed.ts", ({ root }) => ({ args: [root] }));
      return { world, page: await openCrossing(`${world.host.url}/`, scope) };
    },
    async ({ world, page }) => {
      const { seed, ask, host } = world;
      const B = seed.alternatives.B;
      const focus = (subjectUniqueId: string, link: string | null) => ({
        documentKey: link ? `${seed.document}-link` : seed.document,
        placement: { hostDocumentKey: seed.document, linkUniqueId: link },
        subjectUniqueId,
      });
      const question = {
        kind: "scene",
        scene: {
          focus: [focus("duct", null), focus("fan", "east"), focus("fan", "west")],
          contextPaddingFt: 12,
          contextRepresentation: "meshes",
        },
      };
      const inB = { alternative: B, documentKey: seed.document };
      const peaSweep = async (selection: object, polyline: number[][]) => {
        const sweep = { kind: "clearance", clearance: { ...PROFILE, polyline } };
        const said = await ask("space.query", { ...selection, question: sweep });
        return [said.selection.origin, timeless(said.answer)];
      };
      const choose = (name: string) =>
        page.click({ role: "radio", name, within: `${within} [aria-label="Design"]` });
      const chooseB = () => choose(`Alternative B · r${B.revision}`);

      const observedAsk = { basis: seed.basis, question };
      const observed = await ask("space.query", observedAsk);
      expect(observed).toMatchObject({
        status: "answered",
        selection: { origin: "observed" },
        provenance: { observationIds: seed.observationIds },
      });
      const { observationIds, basis } = observed.provenance;
      const inObserved = { observationIds, basis };
      const observedScene: string = observed.answer.artifact.id;
      const asked = encodeURIComponent(JSON.stringify(observedAsk));
      await page.goto(`${host.url}/crossing?ask=${asked}`);
      const before = await page.drawn();
      expect(before).toMatchObject({
        scene: observedScene,
        design: "Observed reality",
        origin: { origin: "observed" },
        proposals: null,
      });

      const real = await sceneFile(world.host, observedScene);
      type Scene = typeof real;
      const element = (scene: Scene, id: string, link: string | null) =>
        scene.elements.find(
          ({ handle }) => handle.uniqueId === id && (handle.linkInstanceUniqueId ?? null) === link,
        )!;
      const westFan = element(real, "fan", "west").bounds;
      const duct = element(real, "duct", null).bounds;
      const pickPath = async (): Promise<number[][]> => {
        const fan = "UniqueId:fan@doc-space-offline/west";
        await page.pick(real.bounds, [westFan], (s) => s.subject === fan);
        return (await page.pick(real.bounds, [duct], (s) => !!s.path)).path;
      };
      const path = await pickPath();
      const observedSweep = await page.sweep(1);
      expect(await peaSweep(inObserved, path)).toEqual(["observed", observedSweep]);

      await chooseB();
      const proposed = await ask("space.query", { ...inB, question });
      expect(proposed.selection.origin).toBe("proposed");
      const proposedScene: string = proposed.answer.artifact.id;
      expect(proposedScene).not.toBe(observedScene);
      const drawn = await page.drawn(proposedScene);
      const asProposed = {
        design: `Proposed · Alternative B, revision ${B.revision}`,
        origin: { origin: "proposed", alternative: B },
        pinRefusal: "A proposed design is never pinned as observed reality",
      };
      expect(drawn).toMatchObject(asProposed);
      const edits = drawn.proposals.map((p: { edit: string }) => p.edit);
      expect(edits.sort().join()).toBe("move-fan,new-pipe,reroute-duct");
      const designIn = (url: string) => new URL(url).searchParams.get("design");
      expect(designIn(drawn.url)).toBe(`${B.id}:${B.revision}`);
      expect(drawn.path, "the person's path stays across designs").toEqual(path);
      const plan = await sceneFile(world.host, proposedScene);
      const [west, east] = [element(plan, "fan", "west"), element(plan, "fan", "east")];
      expect(west.bounds, "the unmoved twin stays").toEqual(westFan);
      expect(west.handle.proposal ?? null).toBeNull();
      expect(east.handle.proposal).toBe("move-fan");
      expect(east.bounds.minX).toBe(element(real, "fan", "east").bounds.minX + 10);

      const proposedSweep = await page.sweep(1);
      expect(await peaSweep(inB, path)).toEqual(["proposed", proposedSweep]);
      expect(proposedSweep.verdict).toBe("full-blocked");
      expect(named(proposedSweep)).toContain("fan@east move-fan");
      const blocked = await page.read();
      expect(blocked.obstructions).toContain("(proposed: move-fan)");
      expect(blocked.pinRefusal).toBe(asProposed.pinRefusal);

      await choose("Observed reality");
      const back = await page.drawn(observedScene);
      expect(back.origin.origin).toBe("observed");
      expect(designIn(back.url)).toBeNull();
      expect(timeless(back.sweep!.answer), "the observed answer is kept").toEqual(observedSweep);
      expect(await page.sweep(2)).toEqual(observedSweep);

      await chooseB();
      await page.drawn(proposedScene);
      await page.tab.evaluate(() => (Object.assign(window, { stale: true }), true));
      await page.tab.send("Page.reload");
      await page.until("the reload", () => page.tab.evaluate(() => !("stale" in window)));
      const reloaded = await page.drawn(proposedScene);
      expect(reloaded).toMatchObject({ ...asProposed, path: null });
      expect(designIn(reloaded.url)).toBe(`${B.id}:${B.revision}`);

      const added = (edit: string) =>
        plan.elements.find(({ handle }) => handle.proposal === edit)!.bounds;
      const [pipe, reroute] = [added("new-pipe"), added("reroute-duct")];
      const openPipe = { ...pipe, minX: pipe.minX + 0.5, maxX: reroute.minX - 0.75 };
      const pickPipe = () =>
        page.pick(plan.bounds, [openPipe], (s) => s.subject === "proposal:new-pipe");
      await pickPipe();
      const clash = await page.pick(plan.bounds, [reroute], (s) => !!s.path, { again: pickPipe });
      const clashSweep = await page.sweep(1);
      expect(await peaSweep(inB, clash.path!)).toEqual(["proposed", clashSweep]);
      expect(clashSweep.verdict).toBe("full-blocked");
      expect(named(clashSweep)).toContain("duct@host reroute-duct");

      await page.button("Clear picks");
      await choose("Observed reality");
      await page.drawn(observedScene);
      expect(await pickPath(), "the same picks give the same path").toEqual(path);
      expect(await page.sweep(1)).toEqual(observedSweep);
      await page.cut();
      await page.button("Pin crossing");
      const pinned = await page.pinned();
      expect(pinned).toMatchObject({ scene: observedScene, gaps: [] });
      expect(await page.sweep(1)).toEqual(observedSweep);
    },
  ),
);
