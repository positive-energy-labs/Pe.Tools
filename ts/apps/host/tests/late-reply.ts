import { Effect } from "effect";
import { jsonReply, type ExchangeFn, type TestWireReply } from "./action-host.ts";

const lost = jsonReply("not an answer", 502);

export function lossyTransport(
  targetKey: string,
  rewrite?: (reply: TestWireReply) => TestWireReply,
  skip = 0,
) {
  const held = new Map<string, TestWireReply>();
  let proven = false;
  const wrap =
    (base: ExchangeFn): ExchangeFn =>
    (session, request) => {
      if (request.method === "GET") {
        const id = request.path.split("?")[0]!.split("/").at(-1) ?? "";
        return (proven && held.get(id)) || lost;
      }
      const parsed = JSON.parse(request.body || "{}") as { key?: string; requestId?: string };
      const answer = base(session, request);
      if (parsed.key !== targetKey || skip-- > 0) return answer;
      const keep = (reply: TestWireReply) => {
        held.set(parsed.requestId ?? "", rewrite ? rewrite(reply) : reply);
        return lost;
      };
      return Effect.isEffect(answer) ? Effect.map(answer, keep) : keep(answer);
    };
  return {
    wrap,
    prove: () => {
      proven = true;
    },
  };
}
