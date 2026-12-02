import { expect, test, vi } from "vite-plus/test";
import { createCapabilityCatalogSource } from "../src/pea/capabilities.ts";

const status = (notices: string[]) => ({
  state: "ready" as const,
  ...(notices.length ? { reason: notices.join("; ") } : {}),
});
const content = (sourceDiagnostics?: { packages: string[]; skills: string[] }) => async () => ({
  packages: [],
  skills: [],
  diagnostics: [],
  ...(sourceDiagnostics
    ? {
        sources: {
          packages: status(sourceDiagnostics.packages),
          skills: status(sourceDiagnostics.skills),
        },
      }
    : {}),
});
const read = async (sourceDiagnostics?: { packages: string[]; skills: string[] }) => {
  vi.stubGlobal("fetch", async () => Response.json({ operations: [] }));
  try {
    const source = createCapabilityCatalogSource({
      hostBaseUrl: "http://fixture",
      registrations: [],
      heldMachine: () => {
        throw Error("No held census in this fixture");
      },
      machine: async () =>
        ({ legs: {}, revit: { sessions: [], unclassifiedAttachments: [] } }) as never,
      content: content(sourceDiagnostics),
    });
    return (await source.read({})).sources;
  } finally {
    vi.unstubAllGlobals();
  }
};

test("a Pod problem answers for packages and never for skills", async () => {
  const sources = await read({
    packages: ["default/src/Missing.cs: Entrypoint has no admitted source file."],
    skills: [],
  });
  expect(sources.packages?.reason).toBe(
    "default/src/Missing.cs: Entrypoint has no admitted source file.",
  );
  expect(sources.skills).toEqual({ state: "ready" });
});

test("a skill publication notice answers for skills and never for packages", async () => {
  const sources = await read({ packages: [], skills: ["skill pea/x: not published"] });
  expect(sources.skills?.reason).toBe("skill pea/x: not published");
  expect(sources.packages).toEqual({ state: "ready" });
});

test("no diagnostics read ok on both", async () => {
  const sources = await read();
  expect([sources.packages, sources.skills]).toEqual([{ state: "ready" }, { state: "ready" }]);
});

// Field fault (0.7.36): a census that could not refresh failed the tool list and raised the chat's
// "list of tools" banner. The catalog now answers from the held census and says the census is old.
test("a failing census refresh leaves the tool list readable and says the census is out of date", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ operations: [] }));
  try {
    const held = { legs: {}, revit: { sessions: [], unclassifiedAttachments: [] } } as never;
    const source = createCapabilityCatalogSource({
      hostBaseUrl: "http://fixture",
      registrations: [],
      machine: async () => {
        throw Error("Machine census is awaiting the current inventory");
      },
      heldMachine: () => held,
      content: content(),
    });
    const catalog = await source.read({});
    expect(catalog.sources.census).toEqual({
      state: "unknown",
      reason:
        "The open-document census is out of date: Machine census is awaiting the current inventory",
    });
  } finally {
    vi.unstubAllGlobals();
  }
});
