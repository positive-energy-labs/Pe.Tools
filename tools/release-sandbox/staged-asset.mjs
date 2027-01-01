import { createReadStream, renameSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { basename, join } from "node:path";
import { pipeline } from "node:stream/promises";

const [folder, portFile] = process.argv.slice(2);
const server = createServer(async (request, response) => {
  const name = basename(request.url ?? "");
  const path = join(folder, name);
  const length = name.endsWith(".msi") && statSync(path, { throwIfNoEntry: false })?.size;
  if (!length || !["GET", "HEAD"].includes(request.method ?? "")) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, {
    "content-type": "application/octet-stream",
    "content-length": length,
  });
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  try {
    await pipeline(createReadStream(path), response);
  } catch (error) {
    process.stderr.write(`Asset transfer interrupted: ${error.code ?? error.message}\n`);
  }
});
server.listen(0, "127.0.0.1", () => {
  const temp = `${portFile}.tmp`;
  writeFileSync(temp, String(server.address().port), { flag: "wx" });
  renameSync(temp, portFile);
});
