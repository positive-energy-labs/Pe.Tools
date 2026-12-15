/**
 * The fleet's event surface on the wire (`/pe/bridge`, the `world` resource read). Every field
 * sent is named here, so a field the fleet keeps for its own use (selection guards, intake
 * bookkeeping) never reaches a client unless it is declared and named.
 */
import type { FleetDocument, FleetEvent, RevitSessionRef } from "@pe/host-core";

export const bridgeSession = (s: RevitSessionRef): RevitSessionRef => ({
  sessionId: s.sessionId,
  process: {
    id: s.process.id,
    startUtcUnixMs: s.process.startUtcUnixMs,
    instanceId: s.process.instanceId,
  },
  year: s.year,
  sdkSessionId: s.sdkSessionId,
  buildStamp: s.buildStamp,
  selector: {
    lane: s.selector.lane,
    serviceName: s.selector.serviceName,
    sourceRoot: s.selector.sourceRoot,
    installedRoot: s.selector.installedRoot,
  },
});
const bridgeDocument = (d: FleetDocument): FleetDocument => ({
  sessionId: d.sessionId,
  act: {
    key: d.act.key,
    fence: {
      incarnationId: d.act.fence.incarnationId,
      openId: d.act.fence.openId,
      keyEpoch: d.act.fence.keyEpoch,
    },
  },
  title: d.title,
  isActive: d.isActive,
  changeRevision: d.changeRevision,
  isFamilyDocument: d.isFamilyDocument,
  address: d.address,
  projectHome: d.projectHome,
  path: d.path,
  centralPath: d.centralPath,
  persistence: d.persistence,
  window: d.window,
  isModified: d.isModified,
});
export const bridgeEvent = (event: FleetEvent): FleetEvent => {
  switch (event.type) {
    case "roster":
      return {
        type: "roster",
        roster: {
          sessions: event.roster.sessions.map(bridgeSession),
          documents: event.roster.documents.map(bridgeDocument),
          // Lineage rows are decoded by a strict schema at intake, so they hold named fields only.
          lineage: event.roster.lineage,
          complete: event.roster.complete,
        },
      };
    case "document-changed":
      return { type: "document-changed", document: bridgeDocument(event.document) };
    case "session-ended":
      return { type: "session-ended", sessionId: event.sessionId };
  }
};
