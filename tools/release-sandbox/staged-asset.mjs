import { createReadStream, statSync, writeFileSync, renameSync } from "node:fs";
import { createServer } from "node:http";
import { basename } from "node:path";
import { pipeline } from "node:stream/promises";

const [msi, portFile] = process.argv.slice(2);
const name = basename(msi);
const length = statSync(msi).size;
const server = createServer(async (request, response) => {
  if (request.url !== `/${name}` || !["GET", "HEAD"].includes(request.method)) {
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
    await pipeline(createReadStream(msi), response);
    process.stdout.write(`Served ${name} (${length} bytes)\n`);
  } catch (error) {
    process.stderr.write(`Asset transfer interrupted: ${error.code ?? error.message}\n`);
  }
});
server.listen(0, "127.0.0.1", () => {
  const temp = `${portFile}.tmp`;
  writeFileSync(temp, String(server.address().port), { flag: "wx" });
  renameSync(temp, portFile);
});
