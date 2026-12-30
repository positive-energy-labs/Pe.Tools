import { DOC_KEY, DOC_FENCE, SESSION_ID, type openMcpSession } from "./action-host.ts";
type Session = Pick<Awaited<ReturnType<typeof openMcpSession>>, "callTool">;
export const actionSource = `import {host} from "@pe/sdk";
export default async body=>{
 let row=await host("actions.admit",{body});
 while(row.state==="running") [row]=await host("actions.read",{query:{id:body.id,wait:"30000"}});
 return row;
}`;
export const runAction = (
  pea: Session,
  key: string,
  input: object,
  target: object = { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
) =>
  pea.callTool("run", {
    mode: "commit",
    source: actionSource,
    input: { id: crypto.randomUUID(), key, target, input },
  });
export const runHost = (
  pea: Session,
  id: string,
  input: object,
  documentKey?: string,
  sessionId?: string,
) =>
  pea.callTool("run", {
    mode: "commit",
    documentKey,
    sessionId,
    source: `import {host} from "@pe/sdk";export default input=>host(${JSON.stringify(id)},input)`,
    input,
  });
import { bindWork, workQuery, type WorkKey, type WorkHandle } from "@pe/host-contracts/agent";
export const runWork = (pea: Session, route: string, key: WorkKey = bindWork(route, DOC_KEY)) =>
  pea.callTool("run", {
    source: `import {host} from "@pe/sdk"; export default async input=>{
  const {schema,history,...work}=await host("work.get",input);
  return work;
  }`,
    input: { params: { route }, query: workQuery(key) },
  });
export const runCells = (
  pea: Session,
  route: string,
  revision: number,
  input: Record<string, unknown> & { seen?: WorkHandle[] },
  key: WorkKey = bindWork(route, DOC_KEY),
) =>
  runHost(pea, "cells.edit", {
    body: {
      product: route,
      ...input,
      seen: [{ key, revision }, ...(input.seen ?? [])],
      meta: { surface: { kind: "route", id: route }, gestureId: crypto.randomUUID() },
    },
  });
export const runPatch = (pea: Session, route: string, expectedRevision: number, input: object) =>
  runHost(pea, "work.apply", {
    params: { route },
    query: { target: DOC_KEY },
    body: { ...input, expectedRevision, press: null, kind: "apply" },
  });
