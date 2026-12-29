import { describe, expect, it } from "vite-plus/test";
import { cloudIdentity, type Machine } from "@pe/host-contracts/agent";
import { createDocumentsCatalog } from "../src/documents-catalog.ts";

function fakeMachine(options?: {
  readonly openCloud?: boolean;
  readonly noRevit?: boolean;
}): Machine {
  if (options?.noRevit) {
    return {
      revit: { sessions: [], unclassifiedAttachments: [], years: [2025, 2026] },
      legs: {},
    } as unknown as Machine;
  }
  return {
    revit: {
      sessions: [
        {
          row: {
            launchId: "revit-26",
            revitMajorYear: 2026,
            revitProductVersion: "2026.0",
            runtimeTfm: "net8.0-windows",
            shape: "isolated",
            custody: "controlled",
            state: "ready",
            process: {
              pid: 4242,
              startTimeUtcTicks: "639342048000000000",
              executablePath: "Revit.exe",
            },
            products: [],
          },
          attachment: {
            session: "bridge-1",
            documents: [
              {
                key: "doc-open-1",
                title: "Clinic_MEP_R26",
                address: options?.openCloud
                  ? "cld://US/{11111111-1111-1111-1111-111111111111}p/{22222222-2222-2222-2222-222222222222}Clinic.rvt"
                  : "C:\\Models\\Clinic_MEP_R26.rvt",
                isActive: true,
                isFamilyDocument: false,
              },
            ],
          },
          documents: [
            {
              key: {
                id: "doc-open-1",
                kind: "project",
                title: "Clinic_MEP_R26",
                modelPath: options?.openCloud
                  ? "cld://US/{11111111-1111-1111-1111-111111111111}p/{22222222-2222-2222-2222-222222222222}Clinic.rvt"
                  : "C:\\Models\\Clinic_MEP_R26.rvt",
                centralPath: null,
                cloudRegion: options?.openCloud ? "US" : null,
                cloudProjectGuid: options?.openCloud
                  ? "11111111-1111-1111-1111-111111111111"
                  : null,
                cloudModelGuid: options?.openCloud ? "22222222-2222-2222-2222-222222222222" : null,
                isDetached: false,
                isWorkshared: false,
                isCentral: false,
              },
              fence: {
                documentKeyId: "doc-open-1",
                openIncarnationId: "inc-1",
                openSequence: 1,
                revisionSequence: 1,
              },
              isActive: true,
              openedAtUtc: "2026-12-27T00:00:00Z",
              basis: null,
            },
          ],
          documentsLeg: {},
        },
      ],
      unclassifiedAttachments: [],
      years: [2025, 2026],
    },
    legs: {},
  } as unknown as Machine;
}

const sampleRecents = {
  result: {
    recents: [
      {
        year: 2026,
        rank: 1,
        title: "Clinic_MEP_R26",
        path: "C:\\Models\\Clinic_MEP_R26.rvt",
        isCloud: false,
        region: null,
        projectGuid: null,
        modelGuid: null,
        savedYear: 2026,
        savedYearFailure: null,
      },
      {
        year: 2025,
        rank: 2,
        title: "Tower_HVAC_R25",
        path: "cld://US/{aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa}PE/{bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb}Tower_HVAC_R25.rvt",
        isCloud: true,
        region: "US",
        projectGuid: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
        modelGuid: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
        savedYear: 2025,
        savedYearFailure: null,
      },
      {
        year: 2025,
        rank: 3,
        title: "Template_Should_Skip",
        path: "C:\\Templates\\Mech.rte",
        isCloud: false,
        region: null,
        projectGuid: null,
        modelGuid: null,
        savedYear: 2025,
        savedYearFailure: null,
      },
    ],
  },
};

describe("createDocumentsCatalog", () => {
  it("recognizes the same cloud document across SDK and Revit addresses", () => {
    const project = "11111111-1111-1111-1111-111111111111";
    const model = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const regionless = cloudIdentity({ path: `cloud:${project}:${model}` });
    expect(regionless).toBe(`${project}/${model}`);
    expect(cloudIdentity({ path: `cld://US/{${project}}p/{${model.toUpperCase()}}Pump.rvt` })).toBe(
      regionless,
    );
  });

  it("lists open + all recents deduped, skips .rte, and reports disabled when cloud search is unwired", async () => {
    const catalog = createDocumentsCatalog({
      machine: () => fakeMachine(),
      readRecents: async () => sampleRecents,
    });

    const result = await catalog.list();
    expect(result.cloudStatus).toBe("disabled");
    expect(result.documents.map((doc) => ({ source: doc.source, title: doc.title }))).toEqual([
      { source: "open", title: "Clinic_MEP_R26" },
      { source: "recent", title: "Tower_HVAC_R25" },
    ]);
    expect(result.documents[0]?.reference).toBe("[Clinic\\_MEP\\_R26](pe-doc:open:doc-open-1)");
  });

  it("reports needs-revit when cloud search is wired with no running session", async () => {
    let searches = 0;
    const readCloudSearch = async () => {
      searches++;
      return { result: { entries: [] } };
    };
    const catalog = createDocumentsCatalog({
      machine: () => fakeMachine({ noRevit: true }),
      readRecents: async () => sampleRecents,
      readCloudSearch,
    });

    const result = await catalog.list();
    expect(result.cloudStatus).toBe("needs-revit");
    expect(searches).toBe(0);
  });

  it("indexes cloud models by default and dedupes against open and recent cloud identities", async () => {
    let searches = 0;
    const readCloudSearch = async () => {
      searches++;
      return {
        result: {
          entries: [
            {
              kind: "model",
              name: "Clinic.rvt",
              path: "PE/Clinic/Clinic.rvt",
              exactSource:
                "cld://US/{11111111-1111-1111-1111-111111111111}p/{22222222-2222-2222-2222-222222222222}Clinic.rvt",
            },
            {
              kind: "model",
              name: "Tower_HVAC_R25.rvt",
              path: "PE/Tower/Tower_HVAC_R25.rvt",
              exactSource:
                "cld://US/{aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa}p/{bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb}Tower_HVAC_R25.rvt",
            },
            {
              kind: "model",
              name: "Campus_Plumbing_R26.rvt",
              path: "PE/Campus/Campus_Plumbing_R26.rvt",
              exactSource:
                "cld://US/{cccccccc-cccc-cccc-cccc-cccccccccccc}p/{dddddddd-dddd-dddd-dddd-dddddddddddd}Campus_Plumbing_R26.rvt",
            },
          ],
        },
      };
    };
    const catalog = createDocumentsCatalog({
      machine: () => fakeMachine({ openCloud: true }),
      readRecents: async () => sampleRecents,
      readCloudSearch,
    });

    const first = await catalog.list();
    expect(first.cloudStatus).toBe("loading");
    await catalog.waitForCloud();

    const second = await catalog.list();
    expect(second.cloudStatus).toBe("ready");
    expect(searches).toBe(1);
    expect(second.documents.map((doc) => ({ source: doc.source, title: doc.title }))).toEqual([
      { source: "open", title: "Clinic_MEP_R26" },
      { source: "recent", title: "Clinic_MEP_R26" },
      { source: "recent", title: "Tower_HVAC_R25" },
      { source: "cloud", title: "Campus_Plumbing_R26" },
    ]);
  });
});
