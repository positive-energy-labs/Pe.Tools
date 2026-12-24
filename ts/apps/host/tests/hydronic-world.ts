import revitAnswers from "../../../packages/host-contracts/src/fixtures/project-home-answers.json" with { type: "json" };
import { HOST_CONTRACT_VERSION } from "../src/build-stamp.ts";
import { randomUUID } from "node:crypto";
import { documentKeySchema } from "@pe/host-contracts/agent";
import { DOC_KEY, jsonReply, type ExchangeFn } from "./action-host.ts";
import { writeRecord, wrote } from "./write-record.ts";

export const SECOND = { key: documentKeySchema.parse("doc-second"), title: "Annex.rvt" };
export const PROJECT = { folder: "Projects/clinic", set: "a".repeat(32) };
export const pipeId = (at: number) =>
  `aaaaaaaa-1111-2222-3333-444444444444-${(0xa000 + at).toString(16).padStart(8, "0")}`;
const fact = (value: unknown) => ({ state: "Value", value, error: null });
const feet = (mm: number) => mm / 304.8;
const SIZES = [15, 20, 25, 32, 40, 50, 65, 80];

export function hydronicWorld(options: { pipes: number; members?: number }) {
  const models = new Map(
    [DOC_KEY, SECOND.key].map((key) => [key, { diameters: new Map<number, number>(), flow: 1 }]),
  );
  const world = {
    models,
    pipes: options.pipes,
    failReads: 0,
    refuseScript: null as string | null,
    failReadsAfterScript: 0,
    calls: [] as { key: string; document: string; input: any }[],
  };
  const systems = [
    ["system-1", "Hydronic Supply 1"],
    ["system-2", "Hydronic Return 1"],
  ].map(([uniqueId, name]) => ({
    uniqueId,
    elementId: 1,
    name,
    domain: "piping",
    source: fact({
      baseConnectorId: 1,
      connectors: [{ connectorId: 1, peers: [{ uniqueId: pipeId(0), connectorId: 1 }] }],
    }),
  }));
  const members = (document: string, count: number) => {
    const model = models.get(document as never)!;
    return Array.from({ length: count }, (_, at) => ({
      uniqueId: pipeId(at),
      elementId: 101 + at,
      name: "Pipe Types",
      kind: "curve",
      flowCubicFeetPerSecond: fact(model.flow / 28.316846592),
      nominalDiameterFt: fact(feet(model.diameters.get(at) ?? 25)),
      lengthFt: fact(10 / 0.3048),
      segment: fact({ uniqueId: "seg-1" }),
      connectors: [
        {
          connectorId: 1,
          peers: [at - 1, at + 1]
            .filter((peer) => peer >= 0 && peer < count)
            .map((peer) => ({ uniqueId: pipeId(peer), connectorId: 1 })),
        },
      ],
    }));
  };
  const exchange: ExchangeFn = (_session, sent) => {
    const { requestId = randomUUID(), key, target, body, request } = JSON.parse(sent.body || "{}");
    const input = body ?? request ?? {};
    const document = JSON.stringify(target ?? "").includes(SECOND.key) ? SECOND.key : DOC_KEY;
    world.calls.push({ key, document, input });
    const ok = (result: unknown, more = {}) =>
      jsonReply({ requestId, key, verdict: "ok", ranOn: target, result, ...more });
    if (key === "host.ops.catalog")
      return ok({
        hostContractVersion: HOST_CONTRACT_VERSION,
        keys: ["scripting.execute", "mep.system.members", "mep.segment.sizes"],
      });
    if (key === "project.home.get")
      return document === DOC_KEY
        ? ok({
            ...revitAnswers.bound,
            path: PROJECT.folder,
            set: PROJECT.set,
          })
        : ok(revitAnswers.unbound);
    if (key === "revit.context.summary") {
      const title = document === DOC_KEY ? "Hospital.rvt" : SECOND.title;
      return ok({ documentTitle: title, document: { title, isFamilyDocument: false } });
    }
    if (key === "mep.system.members") {
      if (world.failReads > 0) {
        world.failReads--;
        return jsonReply(
          { requestId, key, verdict: "failed", code: "Unavailable", detail: "Revit is busy" },
          409,
        );
      }
      if (!input.systemUniqueId) return ok({ systems, systemUniqueId: null, elements: [] });
      const bound = input.maxElements ?? 4096;
      const count = input.systemUniqueId === "system-1" ? world.pipes : (options.members ?? 1);
      if (count > bound)
        return jsonReply(
          {
            requestId,
            key,
            verdict: "failed",
            code: "MepBoundExceeded",
            detail: `More than ${bound} system members (requested maxElements=${bound}). Choose a smaller system. Or raise maxElements up to 16384.`,
          },
          409,
        );
      return ok({
        systems: systems.filter(({ uniqueId }) => uniqueId === input.systemUniqueId),
        systemUniqueId: input.systemUniqueId,
        elements: members(document, count),
      });
    }
    if (key === "mep.segment.sizes")
      return ok({
        segments: [
          {
            uniqueId: "seg-1",
            sizes: SIZES.map((mm) => ({ nominalDiameterFt: feet(mm), innerDiameterFt: feet(mm) })),
          },
        ],
      });
    if (key === "scripting.execute") {
      const model = models.get(document)!;
      const refused = world.refuseScript;
      world.failReads = world.failReadsAfterScript;
      world.failReadsAfterScript = 0;
      const rows = (input.input?.edits ?? []).map((edit: any) => {
        const at = Number.parseInt(edit.uniqueId.slice(-8), 16) - 0xa000;
        if (!refused) model.diameters.set(at, edit.diameter);
        return {
          uniqueId: edit.uniqueId,
          name: `Pipe Types ${101 + at}`,
          before: edit.expected,
          after: edit.diameter,
        };
      });
      return ok(
        {
          status: refused ? "RuntimeFailed" : "Succeeded",
          output: "",
          diagnostics: refused ? [{ severity: "Error", stage: "execute", message: refused }] : [],
          revitVersion: "2026",
          targetFramework: "net8.0-windows",
          executionId: requestId,
          ...(!refused && { data: { rows } }),
          changes: writeRecord(refused ? [] : ["Apply pipe diameters"], {}, { kept: !refused }),
        },
        {
          touched: refused
            ? { kind: "none" }
            : wrote(["Apply pipe diameters"], { modified: [101] }),
        },
      );
    }
    return jsonReply({ requestId, key, verdict: "failed", code: "Unavailable", detail: key }, 409);
  };
  return Object.assign(world, { exchange });
}
