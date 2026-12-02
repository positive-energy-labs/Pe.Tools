import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { capabilityRecentSchema } from "@pe/agent-contracts";
import { hostRevitState } from "./host-ownership.ts";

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
export async function resolveHomeRecent(source: string, year?: string) {
  if (hostRevitState.kind !== "isolated" || !/^recent:/i.test(source)) return source;
  const title = source.slice("recent:".length).toLowerCase();
  const recents = await readHomeRecents(hostRevitState.recentsFile, year);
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

export async function homeSdkArgs(args: readonly string[]) {
  if (hostRevitState.kind !== "isolated") return args;
  const [command, verb, source] = args;
  if (command === "bootstrap")
    throw Error(
      "Align Revit add-ins from the machine host. This home's census is scoped to its own sessions.",
    );
  if (command === "doc" && verb === "list" && args.includes("--recent"))
    throw Error("Read recent documents from the isolated home.");
  if (
    command === "doc" &&
    verb === "open" &&
    source &&
    !args.includes("--reload") &&
    /^recent:/i.test(source)
  ) {
    const year = args.indexOf("--year", 3);
    return [
      command,
      verb,
      await resolveHomeRecent(source, year < 0 ? undefined : args[year + 1]),
      ...args.slice(3),
    ];
  }
  return args;
}
