import { Schema } from "effect";
import { StageAssetJson } from "@pe/agent-contracts";
import {
  CancelOutcome,
  ForkOutcome,
  QueueOutcome,
  SendOutcome,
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
const decodeFork = Schema.decodeUnknownSync(ForkOutcome);
const decodeQueue = Schema.decodeUnknownSync(QueueOutcome);
const decodeAsset = Schema.decodeUnknownSync(StageAssetOutcome);
const encodeAsset = Schema.encodeSync(StageAssetJson);

export const sessionPorts: Ports = {
  agent: {
    send: async (body) => decodeSend(await peClient.call("agent-session.send", { body })),
    setDefaultModel: async (body) =>
      decodeModel(await peClient.call("agent-session.set-default-model", { body })),
    setSessionModel: async (body) =>
      decodeModel(await peClient.call("agent-session.set-model", { body })),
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
