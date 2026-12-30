import type { Bounds } from "@pe/web-kernel/scene/types";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { prove } from "../src/outcome.ts";
import {
  AXES,
  middle,
  openCrossing,
  PROFILE,
  sceneFile,
  seededHost,
  timeless,
} from "./crossing.ts";

interface Seed {
  observationId: string;
  basis: { key: string };
  subject: string;
}
const named = (answer: { obstructions?: { subject: { subjectUniqueId: string } }[] }) =>
  (answer.obstructions ?? []).map((o) => o.subject.subjectUniqueId);
const touches = (a: Bounds, b: Bounds) =>
  AXES.every((k) => a[`max${k}`] >= b[`min${k}`] && a[`min${k}`] <= b[`max${k}`]);
const holds = (b: Bounds, point: number[]) =>
  AXES.every((k, i) => b[`min${k}`] <= point[i]! && point[i]! <= b[`max${k}`]);

test(
  "crossing, seeded world: a sweep names the beam as Pea does, and its pin survives a restart and a lost picture",
  prove(
    async (scope) => {
      const world = await seededHost<Seed>(scope, "j5-seed.ts", ({ home }) => ({
        args: [],
        env: { PE_HOST_RUNTIME_ROOT: join(home, ".local-state") },
      }));
      return { world, page: await openCrossing(`${world.host.url}/`, scope) };
    },
    async ({ world, page }) => {
      const { seed, ask } = world;
      const selection = { basis: seed.basis, observationIds: [seed.observationId] };
      const document = seed.basis.key;
      const subject = seed.subject.replace(/^UniqueId:/, "");
      const placement = { hostDocumentKey: document, linkUniqueId: null };
      const sceneAsk = {
        ...selection,
        question: {
          kind: "scene",
          scene: {
            focus: [{ documentKey: document, placement, subjectUniqueId: subject }],
            contextPaddingFt: 12,
            contextRepresentation: "meshes",
          },
        },
      };
      const projected = await ask("space.query", sceneAsk);
      expect(projected.gap).toBeNull();
      const scene: string = projected.answer.artifact.id;
      const asked = encodeURIComponent(JSON.stringify(sceneAsk));
      await page.goto(`${world.host.url}/crossing?ask=${asked}`);
      const open = await page.drawn();
      expect(open).toMatchObject({ mode: "open", scene, instances: 1 });

      const { x, y, width, height } = open.canvas!;
      const [cx, cy] = [x + width / 2, y + height / 2];
      await page.drag([cx - 120, cy], [cx + 60, cy - 40]);
      const camera = JSON.stringify(open.camera);
      await page.shows("an orbit", (s) => JSON.stringify(s.camera) !== camera);

      const { bounds, elements } = await sceneFile(world.host, scene);
      const own = elements.filter((e) => !e.handle.linkInstanceUniqueId);
      const target = own.find((e) => e.handle.uniqueId === subject)!.bounds;
      const pickSubject = () => page.pick(bounds, [target], (s) => s.subject === seed.subject);
      await pickSubject();
      const section = await page.cut();
      expect(section.kind).toBe("box");
      const away = (b: Bounds) => Math.hypot(...middle(b).map((v, i) => v - middle(target)[i]!));
      const near = own
        .map((e) => e.bounds)
        .filter((b, i) => own[i]!.handle.uniqueId !== subject && touches(b, section.bounds))
        .sort((a, b) => away(a) - away(b))
        .slice(0, 40);
      const { path } = await page.pick(
        bounds,
        near,
        (s) => s.subject === seed.subject && !!s.path && !holds(target, s.path[1]!),
        { again: pickSubject, covered: target },
      );

      const swept = await page.sweep(1);
      const told = await ask("space.query", {
        ...selection,
        question: { kind: "clearance", clearance: { ...PROFILE, polyline: path } },
      });
      expect(timeless(told.answer), "the page shows Pea's own answer").toEqual(swept);
      expect(named(swept)).toContain("beam-b");
      const { measurement, obstructions } = await page.read();
      for (const name of named(told.answer))
        expect(obstructions, "the page names what blocks Pea's own answer").toContain(name);
      await page.button("Hide obstruction");
      const hidden = await page.shows("it hidden", (s) => s.body.includes("Show obstruction"));
      expect(hidden.measurement, "hiding changes no answer").toEqual(measurement);
      expect(await page.sweep(2), "hiding changes no new answer").toEqual(swept);
      await page.button("Show obstruction");
      const shown = await page.shows("it shown", (s) => s.body.includes("Hide obstruction"));
      expect(timeless(shown.measurement)).toEqual(timeless(measurement));

      await page.button("Pin crossing");
      const pinned = await page.pinned();
      const first = pinned.contexts.slice(0, shown.contexts.length);
      expect(first.length).toBeGreaterThan(0);
      for (const context of first) expect(context).toEqual({ lost: true, attached: false });
      expect(pinned.cache!.decodedScenes).toBeLessThanOrEqual(32);
      expect(pinned.cache!.decodedBytes).toBeLessThanOrEqual(pinned.cache!.maxDecodedBytes);
      expect(pinned).toMatchObject({ gaps: [], subject: seed.subject, section });
      const { verdict } = swept;
      expect(pinned.measurement).toMatchObject({ by: "host", method: "engine-sweep", verdict });
      expect(named(pinned.measurement)).toEqual(named(swept));
      expect(pinned.body).toMatch(/path, swept 1 × 1 ft with 0 ft clearance: /);
      const pin = new URL(pinned.url).searchParams.get("pin");
      const pinAddress = () => `${world.host.url}/crossing?pin=${pin}`;

      const far = await world.host.fetch("/pe/space/pins", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          selection,
          scene,
          subject: seed.subject,
          path: [0, 12].map((x) => [x, -8, 0.5]),
          stationFt: 6,
          section,
          camera: pinned.camera,
          measurement: { derive: "clearance", clearance: PROFILE },
          omissions: [],
        }),
      });
      const farPin = await far.json();
      expect(farPin).toMatchObject({ measurement: { verdict: "full-clear" } });
      await page.goto(`${world.host.url}/crossing?pin=${farPin.id}`);
      const clear = await page.pinned();
      expect(clear.measured).toBe(
        "The 12.000 ft path, swept 1 × 1 ft with 0 ft clearance: clear, no surface within the profile and clearance anywhere along it",
      );

      await page.goto("about:blank");
      await world.restart();
      await page.goto(pinAddress());
      const reopened = await page.pinned();
      const same = ["subject", "path", "section", "camera", "measurement", "omissions"] as const;
      for (const key of same) expect(reopened[key], `reopened ${key}`).toEqual(pinned[key]);
      expect(reopened.gaps).toEqual([]);

      await page.goto("about:blank");
      await world.restart(() => {
        const { state } = world.host.paths;
        const files = readdirSync(state, { recursive: true, encoding: "utf8" });
        const kept = files.filter((name) => name.endsWith(scene));
        expect(kept, "the retained picture is on disk").not.toHaveLength(0);
        for (const name of kept) rmSync(join(state, name));
      });
      await page.goto(pinAddress());
      const gapped = await page.shows("the gap", (s) => s.mode === "pinned" && s.gaps?.length);
      expect(gapped.gaps).toEqual([{ role: "scene", sha256: scene, reason: "missing" }]);
      expect(gapped.body).toContain(`scene ${scene.slice(0, 8)} missing`);
      expect(gapped.measurement, "the saved answer stays readable").toEqual(pinned.measurement);
      expect(gapped.omissions).toEqual(pinned.omissions);
    },
  ),
);
