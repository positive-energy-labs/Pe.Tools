/** Verify the checked-in native keys against one exact, running Revit bridge attachment. */
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { HOST_RPC_BRIDGE_SESSION_HEADER } from "../src/contracts/session-contracts.ts";
import { HOST_CONTEXT_HEADER } from "../src/contracts/product.ts";
import { hostOpCatalog, hostOwnedOpCatalog } from "../generated/host-catalog.generated.ts";

const option = (name: string) => {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
};

async function verify() {
  const session = option("--session");
  if (!session) throw Error("Specify --session <bridgeSessionId> to verify a live catalog.");
  const host = option("--host") ?? "http://127.0.0.1:5180";
  const url = new URL("/ops", host);
  url.searchParams.set("session", session);
  const headers = new Headers({ [HOST_RPC_BRIDGE_SESSION_HEADER]: session });
  const contextFile = option("--context-file");
  if (contextFile) {
    if (!["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))
      throw Error("The verifier sends operator context only to a loopback Host.");
    const context = (await readFile(contextFile, "utf8")).trim();
    if (!context) throw Error("The operator context file is empty.");
    headers.set(HOST_CONTEXT_HEADER, context);
  }
  const response = await fetch(url, {
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw Error(`GET ${url} failed: ${response.status} ${await response.text()}`);
  const catalog = z
    .object({
      nativeBoundKeys: z.unknown().optional(),
      bridgeSessionId: z.string().nullable().optional(),
      bridgeCatalogError: z.string().nullable().optional(),
    })
    .parse(await response.json());
  if (catalog.bridgeCatalogError)
    throw Error(
      `GET ${url} could not acquire a live bridge catalog: ${catalog.bridgeCatalogError}`,
    );
  if (catalog.bridgeSessionId !== session)
    throw Error(
      `Target mismatch: requested '${session}', Host reported '${catalog.bridgeSessionId ?? "<missing>"}'.`,
    );
  const keys = catalog.nativeBoundKeys;
  if (!Array.isArray(keys) || keys.length === 0 || keys.some((key) => typeof key !== "string"))
    throw Error(`GET ${url} returned no valid native bound keys.`);
  const bound = new Set<string>(keys);
  // Revit binds the host-owned natives too; only the host calls them.
  const expected = new Set<string>([...hostOpCatalog, ...hostOwnedOpCatalog].map((op) => op.key));
  const unexpected = [...bound].filter((key) => !expected.has(key));
  const unbound = [...expected].filter((key) => !bound.has(key));
  if (bound.size !== keys.length)
    throw Error(`Session ${session} returned duplicate native bindings.`);
  if (unexpected.length)
    throw Error(`Session ${session} returned unexpected native bindings: ${unexpected.join(", ")}`);
  if (unbound.length)
    throw Error(
      `Session ${session} does not bind ${unbound.length} catalog operation(s): ${unbound.join(", ")}`,
    );
  console.log(`Session ${session} binds all ${bound.size} catalog operations.`);
}

await verify().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
