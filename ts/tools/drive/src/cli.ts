import { pathToFileURL } from "node:url";
import { formatModelList } from "./models.ts";
import { census, teardown } from "./teardown.ts";

export async function runCli(argv: readonly string[]): Promise<number> {
  const [verb, run, label] = argv;
  if (!verb || verb === "-h" || verb === "--help") {
    process.stdout.write(
      [
        "Usage:",
        "  node ts/tools/drive/src/cli.ts models",
        "  node ts/tools/drive/src/cli.ts teardown <run>",
        "  node ts/tools/drive/src/cli.ts census <run> [label]",
      ].join("\n") + "\n",
    );
    return 0;
  }
  if (verb === "models") {
    process.stdout.write(`${formatModelList()}\n`);
    return 0;
  }
  if (verb === "teardown") {
    if (!run) {
      process.stderr.write("Usage: teardown <run>\n");
      return 1;
    }
    await teardown(run);
    return 0;
  }
  if (verb === "census") {
    if (!run) {
      process.stderr.write("Usage: census <run> [label]\n");
      return 1;
    }
    census(run, label || "census");
    return 0;
  }
  process.stderr.write(`Unknown command: ${verb}\n`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const code = await runCli(process.argv.slice(2));
  if (code !== 0) process.exit(code);
}
