import { gestures, openBrowser } from "@pe/browser";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { calc } from "@pe/ducts-contract/product/fans";
import {
  bindWork,
  routeAddress,
  subjectCode,
  subjectRefCodeSchema,
} from "@pe/host-contracts/agent";
import { expect, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { DOC_KEY, jsonReply, type ExchangeFn } from "./action-host.ts";
import { bootFans, FAN, fanWorld } from "./fans-put-back-world.ts";

const shots =
  process.env.FIRM_NAMES_OUT ?? join(import.meta.dirname, "../../../../.artifacts/firm-names");
const DEFAULTS = {
  requiredEsp: "PE_M_Fan_ExternalStaticPressure",
  fanFlow: "PE_M_Fan_AirFlowDesign",
  componentDrop: "Pressure Drop",
  terminalDrop: "PE_M_Grd_ExternalStaticPressure",
  fittingCoefficient: "Pe_C",
  terminalFlow: "PE_M_Grd_AirFlow",
  label: "PE_G___TagInstance",
};
const OWN = {
  requiredEsp: "Design Static",
  fanFlow: "Design Flow",
  terminalDrop: "Grille Loss",
  terminalFlow: "revit:Flow",
  label: "Mark",
};
const HELD: Record<string, string> = { Mark: "AHU-7", PE_G___TagInstance: "FC-1" };

function firmWorld() {
  const world = fanWorld();
  const asked: Record<string, any> = {};
  const revit = (...sent: Parameters<ExchangeFn>) =>
    new TextDecoder().decode((world.exchange(...sent) as ReturnType<typeof jsonReply>).body);
  const exchange: ExchangeFn = (session, sent) => {
    const { requestId, key, body, target } = JSON.parse(sent.body || "{}");
    const slots = { ...DEFAULTS, ...body?.slots };
    const name = HELD[slots.label] ?? HELD.Mark!;
    const label = HELD[slots.label] ?? null;
    asked[key] = body;
    if (key === "host.ops.catalog") {
      const answer = JSON.parse(revit(session, sent));
      answer.result.keys.push("ducts.assign-fan.preview");
      return jsonReply(answer);
    }
    if (key === "ducts.assign-fan.preview")
      return jsonReply({
        requestId,
        key,
        verdict: "ok",
        ranOn: target,
        result: {
          previewOnly: true,
          systemId: body.systemId,
          unitId: body.unitId,
          outcome: "planned",
          check: `SA: base equipment ${name} (${body.unitId})`,
        },
      });
    if (!key.startsWith("ducts.snapshot") && !key.startsWith("ducts.apply"))
      return world.exchange(session, sent);
    const named = JSON.parse(
      revit(session, sent)
        .replaceAll(DEFAULTS.requiredEsp, slots.requiredEsp)
        .replaceAll("Observed flow", slots.fanFlow)
        .replaceAll("FC-1", name),
    );
    if (key.startsWith("ducts.snapshot")) {
      named.result.slots = slots;
      for (const node of named.result.nodes) {
        if (node.kind === "equipment") Object.assign(node, { label });
        if (node.kind === "terminal")
          Object.assign(node, {
            flowParameter: slots.terminalFlow,
            facts: [
              { key: "flow", value: 100, unit: "cfm", provenance: "designer-stated" },
              ...node.facts,
            ],
          });
      }
    }
    return jsonReply(named);
  };
  return { ...world, exchange, asked };
}

test.each([
  ["own", OWN, "AHU-7", "Design Flow"],
  ["defaults", null, "FC-1", DEFAULTS.fanFlow],
] as const)(
  "Chromium: a firm with %s parameter names meets those names on pages, in receipts and through Pea",
  async (name, parameters, unit, flow) => {
    const owner = join(webClient, "pe-web-build.json");
    expect(
      existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
      `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
    ).toBe(resolveDesktopHostConfig().serviceName);
    mkdirSync(shots, { recursive: true });
    const world = firmWorld();
    const host = await bootFans(world, webClient);
    const browser = await openBrowser({
      mode: "headless",
      args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
    });
    const seen: Record<string, string> = {};
    let failed: (() => Promise<unknown>) | undefined;
    try {
      if (parameters) {
        mkdirSync(join(host.firm, "Settings"), { recursive: true });
        writeFileSync(join(host.firm, "Settings", "ducts.json"), JSON.stringify({ parameters }));
      }
      const page = await browser.page();
      await page.send("Page.enable");
      await page.send("Emulation.setDeviceMetricsOverride", {
        width: 1600,
        height: 1000,
        deviceScaleFactor: 1,
        mobile: false,
      });
      const input = gestures(page);
      const text = () => page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
      const keep = async (view: string) => {
        seen[view] = await page.evaluate(() => document.documentElement.outerHTML);
        await input.shot(join(shots, `${name}-${view}.png`));
      };
      failed = () => keep("failed");
      const says = (words: string) => expect.poll(text, { timeout: 12_000 }).toContain(words);
      const loaded = () => expect.poll(text, { timeout: 20_000 }).not.toContain("Loading");
      const press = (label: string) =>
        expect
          .poll(() => input.click({ role: "button", name: label }), { timeout: 12_000 })
          .toMatchObject({ outcome: "done" });
      const go = (url: string) => page.send("Page.navigate", { url: host.baseUrl + url });

      await host.stageFlow(120);
      await go(
        routeAddress("fans").link(
          { fan: { kind: "ids", ids: [subjectRefCodeSchema.parse(`${FAN}#port:0`)] } },
          { target: DOC_KEY },
        ),
      );
      await says(unit);
      await loaded();
      await press("Write to Revit");
      await says(`${unit} · 100 · ${flow}`);
      await keep("fans-write");
      await go(
        routeAddress("duct-systems").link(
          { system: { kind: "ids", ids: [subjectCode({ keyKind: "system-name", key: "SA" })] } },
          { target: DOC_KEY },
        ),
      );
      await says("Equipment label");
      await loaded();
      await says(unit);
      await keep("ducts");
      await go(`/settings?target=${encodeURIComponent(DOC_KEY)}`);
      await says("Equipment label");
      await keep("settings");

      await host.stage(
        "Choose the fan of SA",
        [
          {
            path: ["writeIntent", "edit"],
            value: { value: { fan: { unitId: 100, systemId: 900 } } },
          },
        ],
        "duct-systems",
      );
      const assigned = await host.act("ducts.rehearse-assign-fan", {
        work: {
          key: bindWork("duct-systems", DOC_KEY),
          revision: (await host.work("duct-systems")).revision,
        },
      });
      seen.assigned = JSON.stringify(assigned);
      expect(assigned, seen.assigned).toMatchObject({ state: "succeeded" });
      expect(seen.assigned).toContain(`base equipment ${unit} (100)`);
      const plan = await host.plan();
      expect(plan, JSON.stringify(plan)).toMatchObject({ state: "succeeded" });
      seen.plan = JSON.stringify(plan);
      expect(seen.plan).toContain(unit);
      expect(world.asked["ducts.apply.plan"].slots).toMatchObject({ ...DEFAULTS, ...parameters });
      expect(world.asked["ducts.apply.plan"].equipmentFlows).toMatchObject([{ cfm: 120 }]);

      for (const [read, args] of [
        ["fans.roster", {}],
        ["fans.pressures", {}],
        ["ducts.pricing", { system: ["SA"] }],
        [calc.key, { fan: [`${FAN}#port:0`] }],
      ] as const) {
        seen[read] = await host.read(read, { target: DOC_KEY, ...args });
        expect(JSON.parse(seen[read]), seen[read].slice(0, 400)).toHaveProperty("value");
        expect(seen[read], read).toContain(unit);
      }
      const ours = Object.keys(seen).filter((view) => /PE_[A-Z]_/.test(seen[view]!));
      if (parameters) expect(ours).toEqual([]);
      else expect(ours).toEqual(expect.arrayContaining(["fans-write", "plan"]));
    } catch (error) {
      await failed?.().catch(() => null);
      throw error;
    } finally {
      await browser.close();
      await host.close();
    }
  },
  120_000,
);
