import { Schema } from "effect";
import { StageAssetJson } from "@pe/agent-contracts";
import {
  CancelOutcome,
  ForkOutcome,
  OrganizeInput,
  OrganizeOutcome,
  QueueOutcome,
  SendOutcome,
  SessionItemsPage,
  SetModelOutcome,
  StageAssetOutcome,
  type SessionRef,
} from "@pe/agent-contracts/pea-session";
import { peClient } from "#/host/pe-client";
import type { createComposer } from "./composer-controller";

type Ports = Pick<Parameters<typeof createComposer>[0], "agent" | "assets">;
const decodeSend = Schema.decodeUnknownSync(SendOutcome);
const decodeModel = Schema.decodeUnknownSync(SetModelOutcome);
const decodeCancel = Schema.decodeUnknownSync(CancelOutcome);
const decodeItemsPage = Schema.decodeUnknownSync(SessionItemsPage);
const decodeFork = Schema.decodeUnknownSync(ForkOutcome);
const decodeQueue = Schema.decodeUnknownSync(QueueOutcome);
const decodeAsset = Schema.decodeUnknownSync(StageAssetOutcome);
const encodeAsset = Schema.encodeSync(StageAssetJson);

export const sessionPorts: Ports = {
  agent: {
    send: async (body) => decodeSend(await peClient.call("agent-session.send", { body })),
    setModel: async (body) => decodeModel(await peClient.call("agent-session.set-model", { body })),
    cancel: async (body) => decodeCancel(await peClient.call("agent-session.cancel", { body })),
    editQueued: async (body) =>
      decodeQueue(await peClient.call("agent-session.edit-queued", { body })),
    promoteQueued: async (body) =>
      decodeQueue(await peClient.call("agent-session.promote-queued", { body })),
  },
  assets: {
    stage: async (input) =>
      decodeAsset(await peClient.call("agent-session.stage-asset", { body: encodeAsset(input) })),
  },
};

export const forkSession = async (session: SessionRef) =>
  decodeFork(await peClient.call("agent-session.fork", { body: { session } }));

const encodeOrganize = Schema.encodeSync(OrganizeInput);
const decodeOrganize = Schema.decodeUnknownSync(OrganizeOutcome);
export const organizeSession = async (input: typeof OrganizeInput.Type) =>
  decodeOrganize(await peClient.call("agent-session.organize", { body: encodeOrganize(input) }));

export const loadSessionItems = async (session: SessionRef, before?: string) =>
  decodeItemsPage(
    await peClient.call("thread.items", { params: { id: session }, query: { before } }),
  );

export async function exportSession(session: SessionRef) {
  const response = await peClient.response("thread.export", { params: { id: session } });
  if (!response.ok) return false;
  const link = document.createElement("a");
  link.download =
    /filename="([^"]+)"/.exec(response.headers.get("content-disposition") ?? "")?.[1] ??
    "session.json";
  link.href = URL.createObjectURL(await response.blob());
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 0);
  return true;
}
