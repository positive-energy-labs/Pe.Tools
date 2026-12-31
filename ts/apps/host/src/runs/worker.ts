import { registerHooks, stripTypeScriptTypes } from "node:module";
import { SourceTextModule } from "node:vm";
import { context, payload, readArtifact, respond, type Artifact } from "../../sdk/ipc.ts";

const modules = new Map([
  ["@pe/documents", new URL("../../sdk/documents.ts", import.meta.url).href],
  ["@pe/revit", new URL("../../sdk/revit.ts", import.meta.url).href],
  ["@pe/sdk", new URL("../../sdk/sdk.ts", import.meta.url).href],
  ["@pe/ducts", new URL("../../../ducts/index.mjs", import.meta.url).href],
]);
registerHooks({
  resolve(specifier, ctx, next) {
    const url = modules.get(specifier);
    return url ? { url, shortCircuit: true } : next(specifier, ctx);
  },
});

type Job = { runId: string; root: string; source: string; input: unknown; spilled: boolean };
async function execute({ runId, root, source, input, spilled }: Job) {
  try {
    const js = stripTypeScriptTypes(source);
    const imports = new SourceTextModule(js).moduleRequests
      .map((r) => r.specifier)
      .filter((s) => s.startsWith("@pe/"));
    process.send!({ runId, imports });
    const mod = await import(
      "data:text/javascript;base64," + Buffer.from(js).toString("base64") + "#" + runId
    );
    const main = mod.default ?? mod.main ?? mod.result;
    const value =
      typeof main === "function"
        ? await main(spilled ? readArtifact(input as Artifact) : input)
        : main;
    process.send!({ runId, result: payload(value ?? null, root) });
  } catch (error) {
    const denied = error as NodeJS.ErrnoException & { permission?: string; resource?: string };
    const message =
      denied?.code === "ERR_ACCESS_DENIED" && denied.permission === "FileSystemWrite"
        ? "TypeScript runs can write only to their artifact directory. Use file tools on the Host machine for other files." +
          (/(?:^|[\\/])Pods[\\/]/i.test(denied.resource ?? "")
            ? ' Edit pod.json there. For a new Pod member use host("actions.admit", { body: { id: crypto.randomUUID(), key: "pod.member.write", target: { kind: "host" }, input: { pod, path, content } } }) in commit mode. For an existing member use pod.member.save with expectedSha256 from pod.member.read. These commands exclude pod.json.'
            : "")
        : String(error);
    process.send!({ runId, error: message });
  }
}
process.on("message", (message: Job | Parameters<typeof respond>[0]) => {
  if ("id" in message) respond(message);
  else void context.run(message, () => execute(message));
});
process.on("disconnect", () => process.exit());
