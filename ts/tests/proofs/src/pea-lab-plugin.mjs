import { readFileSync } from "node:fs";
import { request } from "node:http";

const { agent, mcp } = JSON.parse(readFileSync(process.env.PEA_LAB, "utf8"));

function toHost(req, res) {
  const { authorization: _, host: __, "accept-encoding": ___, ...headers } = req.headers;
  const onward = request(mcp, { method: req.method, headers }, (from) => {
    const kind = String(from.headers["content-type"]);
    if (!kind.includes("json")) {
      res.writeHead(from.statusCode, from.headers);
      return from.pipe(res);
    }
    const parts = [];
    from.on("data", (part) => parts.push(part));
    from.on("end", () => {
      const body = Buffer.concat(parts).toString();
      const reply = body && JSON.parse(body);
      if (reply?.result?.serverInfo) delete reply.result.instructions;
      const { "content-length": _, "transfer-encoding": __, ...kept } = from.headers;
      res.writeHead(from.statusCode, kept);
      res.end(reply ? JSON.stringify(reply) : body);
    });
  });
  onward.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
  res.on("close", () => onward.destroy());
  req.pipe(onward);
}

export default function registerPea(host) {
  host.registerAgent(agent);
  host.registerMcpServer({ name: "pea", path: "/pe/mcp" });
  host.registerHttpHandler((req, res) => {
    if (new URL(req.url, "http://lab.invalid").pathname !== "/pe/mcp") return false;
    toHost(req, res);
    return true;
  });
}
