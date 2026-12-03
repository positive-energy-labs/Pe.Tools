import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { capabilityRecentSchema } from "@pe/agent-contracts";

export async function readHomeRecents(path: string, year?: string) {
  const text = await readFile(path, "utf8").catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "[]";
    throw error;
  });
  const recents = capabilityRecentSchema.array().parse(JSON.parse(text.replace(/^\uFEFF/, "")));
  if (year === undefined) return recents;
  const number = Number(year);
  const fullYear = number < 100 ? 2000 + number : number;
  return recents.filter((row) => row.year === fullYear);
}

/** The pinned SDK resolves recent: through Windows' real Revit.ini regardless of its session roots. */
export async function resolveHomeRecent(
  recentsFile: string | undefined,
  source: string,
  year?: string,
) {
  if (!recentsFile || !/^recent:/i.test(source)) return source;
  const title = source.slice("recent:".length).toLowerCase();
  const recents = await readHomeRecents(recentsFile, year);
  const matches = title ? recents.filter((row) => row.title.toLowerCase().includes(title)) : [];
  const exact = matches.filter((row) => row.title.toLowerCase() === title);
  const match = exact.length === 1 ? exact[0] : matches.length === 1 ? matches[0] : undefined;
  if (!match)
    throw Error(
      matches.length
        ? "Recent title is ambiguous in this home. Use an exact path."
        : "No recent document in this home matches that title.",
    );
  if (match.isCloud && /^cld:\/\//i.test(match.path)) return match.path;
  if (!match.isCloud && isAbsolute(match.path)) return match.path;
  throw Error("The home's recent document has no usable path or cloud identity.");
}

/** Both SDK callers take the local read or dispatch the rewritten argv. */
export async function homeSdkRequest(recentsFile: string, args: readonly string[]) {
  const commandAt = args.findIndex((arg) => !["--json", "--plan", "--installed"].includes(arg));
  const command = args[commandAt];
  const verb = args[commandAt + 1];
  const selector = args.findIndex((arg) => /^recent:/i.test(arg));
  const recent = args[selector];
  const listing = args.includes("--recent");
  const yearAt = args.findIndex((arg) => arg === "--year" || arg === "-y");
  const year = yearAt === -1 ? undefined : args[yearAt + 1];
  if (command === "doc" && verb === "list" && listing) {
    return {
      kind: "local" as const,
      value: {
        exitCode: 0,
        source: "isolated-home",
        diagnostics: [],
        result: { state: "ok", recents: await readHomeRecents(recentsFile, year) },
      },
    };
  }
  if (!listing && recent && (command === "open" || (command === "doc" && verb === "open"))) {
    if (args.includes("--reload")) return { kind: "sdk" as const, args };
    if (args.slice(selector + 1).some((arg) => /^recent:/i.test(arg)))
      throw Error("Expected one recent selector.");
    const source = await resolveHomeRecent(recentsFile, recent, year);
    return {
      kind: "sdk" as const,
      args: args.map((arg, index) => (index === selector ? source : arg)),
    };
  }
  if (
    (listing && args.includes("doc") && args.includes("list")) ||
    (selector >= 0 && args.includes("open"))
  )
    throw Error("Use doc list --recent or doc open recent:<title> in an isolated home.");
  return { kind: "sdk" as const, args };
}
