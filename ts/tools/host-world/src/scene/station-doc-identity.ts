import * as THREE from "three";
import type { ThemePalette } from "../palette";
import type { PickableInfo, TlcSnapshot } from "../types";
import {
  makeArchBox,
  makeArchCylinder,
  makeStrut,
  makeTicketVisual,
  makeTrack,
  tagPickable,
  tickTrack,
} from "./geometry-kit";
import type { WorldLayout } from "./layout-contract";

const SDK = "sdk/DocumentIdentity";
const CONSUMER = "kernel-tla/DocumentIdentityConsumer";

export function canRenderDocIdentityStation(snapshot: TlcSnapshot): boolean {
  return snapshot.modelId === SDK || snapshot.modelId === CONSUMER;
}

type Point = PickableInfo["worldPos"];
type Fence = [number, string, number];
type Target = [] | [string, Fence];
type Lineage = {
  lineageId: string;
  seq: number;
  incarnationId: number;
  kind: string;
  fromKey: string;
  toKey: string;
  fromFence: Fence;
  toFence: Fence;
};
type Ink = Exclude<keyof ThemePalette, "dark">;
type StationLabel = PickableInfo & { tone?: string; priority?: number };

const domainNames = new Map([
  ["work", "Work"],
  ["parked", "Parked"],
  ["tabs", "Tabs"],
  ["threadHeads", "Thread heads"],
]);
const lineageName = new Map([
  ["save-as", "Save As"],
  ["detach", "Detach"],
  ["clone", "Clone"],
]);
const formatFence = ([inc, id, epoch]: Fence) => `inc ${inc} · ${id} · epoch ${epoch}`;
const outcomeName = (value: string) => value.replaceAll("-", " ").replaceAll("_", " ");
const before = (a: Lineage, b: Lineage) =>
  a.incarnationId < b.incarnationId || (a.incarnationId === b.incarnationId && a.seq < b.seq);

export function createDocIdentityStation(
  snapshot: TlcSnapshot,
  palette: ThemePalette,
): WorldLayout {
  const root = new THREE.Group();
  const id = `doc-identity:${snapshot.modelId}`;
  const labels = new Map<string, StationLabel>();
  const motions: Array<(elapsed: number) => void> = [];

  function clear() {
    const resources = new Set<THREE.BufferGeometry | THREE.Material>();
    root.traverse((object) => {
      if (!(object instanceof THREE.Mesh || object instanceof THREE.LineSegments)) return;
      resources.add(object.geometry);
      for (const material of [object.material].flat()) resources.add(material);
    });
    for (const resource of resources) resource.dispose();
    root.clear();
    labels.clear();
    motions.length = 0;
  }

  function project(snap: TlcSnapshot, p: ThemePalette, previous: TlcSnapshot | undefined) {
    clear();
    const s = snap.state;
    const failed = [...snap.invariants, ...snap.impliedActions].filter(
      (check) => !check.ok && !check.error,
    );
    const broken = (...names: string[]) => failed.some(({ name }) => names.includes(name));
    const part = (name: string) => `var:${name}`;

    function label(name: string, title: string, sublabel: string, worldPos: Point, alarm = false) {
      const id = part(name);
      labels.set(id, {
        id,
        kind: "var",
        label: title,
        sublabel,
        worldPos,
        tone: alarm ? "alarm" : undefined,
        priority: alarm ? 0 : 5,
      });
    }

    function box(name: string, size: Point, pos: Point, ink: Ink = "slab") {
      const { group, mat } = makeArchBox(...size, p[ink], p.edge, { partId: part(name) });
      group.position.set(...pos);
      if (ink === "alarm") {
        mat.emissive.setHex(p.alarm);
        mat.emissiveIntensity = 0.65;
      }
      root.add(group);
    }

    function pillar(name: string, value: number) {
      const h = 0.8 + value * 0.65;
      const { group } = makeArchCylinder(0.75, 0.92, h, 8, p.slab, p.edge, { partId: part(name) });
      group.position.set(0, h / 2, -5.6);
      root.add(group);
      label(name, "Revit incarnation", String(value), [0, h + 0.25, -5.6]);
    }

    function cartridge(name: string, ink: Ink, destination: number) {
      const ticket = makeTicketVisual(p.edge);
      ticket.group.visible = true;
      ticket.wafer.visible = false;
      ticket.bodyMat.color.setHex(p.paper);
      ticket.ringMat.color.setHex(p[ink]);
      ticket.ringMat.emissive.setHex(p[ink]);
      ticket.ringMat.emissiveIntensity = ink === "alarm" ? 0.8 : 0.15;
      tagPickable(ticket.group, part(name));
      ticket.group.position.set(0, 0.28, destination);
      root.add(ticket.group);
      if (destination < 2.05) {
        motions.push((elapsed) => {
          ticket.group.position.z = THREE.MathUtils.lerp(
            2.05,
            destination,
            Math.min(1, elapsed / 0.65),
          );
        });
      }
    }

    function rail(name: string, z: number, ink: Ink, active: boolean, x = 0, span = 8) {
      const points = [-1, 0, 1].map(
        (direction) => new THREE.Vector3(x + (direction * span) / 2, 0.46, z),
      );
      const track = makeTrack(points, p[ink], p[ink], {
        partId: part(name),
        beadCount: active ? 3 : 0,
      });
      root.add(track.group);
      tickTrack(track, 0);
      if (active) motions.push((elapsed) => tickTrack(track, elapsed));
    }

    const deck = makeArchBox(22, 0.36, 15, p.desk, p.edgeSoft);
    deck.group.position.y = -0.18;
    root.add(deck.group);

    const gateVar = snap.modelId === SDK ? "act" : "outcome";
    const gateFault = broken(
      "StaleFenceRefused",
      "ClosedNeverBinds",
      "AmbiguousNeverBinds",
      "NoStaleBind",
    );
    box(gateVar, [3.2, 0.25, 3.25], [0, 0.125, 2.05], "recess");
    for (const x of [-1.24, 1.24]) box(gateVar, [0.34, 2.15, 0.64], [x, 1.32, 2.05], "slabAlt");
    box(gateVar, [2.82, 0.24, 0.64], [0, 2.49, 2.05], gateFault ? "alarm" : "host");

    if (snap.modelId === SDK) {
      const live = s.live as Record<
        string,
        { open: boolean; key: string; inc: number; epoch: number; kind: string }
      >;
      const rows = Object.entries(live).filter(([, row]) => row.open);
      const work = s.workAt as string[];
      const parked = s.parkedAt as string[];
      const lineage = s.lineage as {
        active: boolean;
        from: string;
        to: string;
        kind: string;
        hadState: boolean;
      };
      const applied = s.lineageApplied as number;
      const act = s.act as {
        state: string;
        targetKey: string;
        inc: number;
        oid: string;
        epoch: number;
        validAtDispatch: boolean;
      };
      const committed = s.committed as { exists: boolean; key: string; inc: number; oid: string };
      const replay = s.replayOutcome as string;
      const inc = s.inc as number;
      pillar("inc", inc);

      const invalidAddress = (key: string) => snap.openTokenKeys?.includes(key) ?? false;
      const collision = (key: string) => rows.filter(([, row]) => row.key === key).length > 1;
      const rowFault = rows.some(([, row]) => collision(row.key) || invalidAddress(row.key));
      box("live", [12, 0.24, 2.05], [0, 0.12, -3.1]);
      rows.forEach(([, row], i) => {
        box(
          "live",
          [2.4, 0.24, 1.2],
          [(i - (rows.length - 1) / 2) * 2.8, 0.38, -3.1],
          collision(row.key) || invalidAddress(row.key)
            ? "alarm"
            : row.kind === "detached"
              ? "pea"
              : "paper",
        );
      });
      label(
        "live",
        "Open instances",
        rows
          .map(([oid, r]) => `${r.key} · ${formatFence([r.inc, oid, r.epoch])} · ${r.kind}`)
          .join(" / ") || "No open instances",
        [0, 0.85, -3.1],
        rowFault,
      );

      const keys = [
        ...new Set([
          ...work,
          ...parked,
          ...rows.map(([, r]) => r.key),
          ...(lineage.active ? [lineage.from, lineage.to] : []),
        ]),
      ].sort();
      const expected = applied === 1 && lineage.kind === "save-as" ? lineage.to : lineage.from;
      for (const [name, title, values, z] of [
        ["workAt", "Work", work, -0.95],
        ["parkedAt", "Parked", parked, -0.05],
      ] as const) {
        const misplaced = (key: string) =>
          lineage.active && lineage.hadState && values.includes(key) !== (key === expected);
        keys.forEach((key, i) => {
          const x = (i - (keys.length - 1) / 2) * 2.15;
          box(name, [1.85, 0.16, 0.72], [x, 0.08, z], "slabAlt");
          if (values.includes(key) || misplaced(key))
            box(
              name,
              [1.12, 0.16, 0.46],
              [x, 0.24, z],
              misplaced(key) || invalidAddress(key) ? "alarm" : "caution",
            );
        });
        label(
          name,
          title,
          values.join(", ") || "No document key",
          [-5.2, 0.55, z],
          keys.some(misplaced) || values.some(invalidAddress),
        );
      }

      const lineageFault = lineage.active && [lineage.from, lineage.to].some(invalidAddress);
      rail(
        "lineage",
        5.85,
        lineageFault ? "alarm" : lineage.active ? "pea" : "edgeSoft",
        lineage.active && !lineageFault,
      );
      label(
        "lineage",
        "Lineage transfer",
        lineage.active
          ? `${lineageName.get(lineage.kind) ?? lineage.kind} · ${lineage.from} → ${lineage.to}`
          : "No transfer emitted",
        [-2.4, 0.92, 5.85],
        lineageFault,
      );
      box(
        "lineageApplied",
        [1.55, 0.48, 0.9],
        [5.2, 0.24, 5.85],
        applied > 1 ? "alarm" : applied === 1 ? "done" : "slab",
      );
      label(
        "lineageApplied",
        "Lineage applications",
        String(applied),
        [5.2, 0.78, 5.85],
        applied > 1,
      );

      const row = live[act.oid];
      const fenceLive =
        act.inc === inc &&
        row?.open &&
        row.inc === act.inc &&
        row.epoch === act.epoch &&
        row.key === act.targetKey;
      const actFault = gateFault || (act.state !== "none" && invalidAddress(act.targetKey));
      label(
        "act",
        "OpenFence Scanner Gate",
        act.state === "none"
          ? "No act"
          : `${act.state} · ${act.targetKey} · ${formatFence([act.inc, act.oid, act.epoch])}`,
        [0, 2.87, 2.05],
        actFault,
      );
      if (act.state !== "none")
        cartridge(
          "act",
          actFault
            ? "alarm"
            : act.state === "admitted"
              ? "done"
              : fenceLive && act.state === "prepared"
                ? "host"
                : "caution",
          act.state === "admitted" ? 1.15 : act.state === "refused" ? 2.55 : 3.1,
        );

      box("committed", [3.35, 0.32, 2.1], [6.8, 0.16, 2.1], "slabAlt");
      if (committed.exists) box("committed", [1.2, 0.14, 0.7], [6.8, 0.39, 1.73], "done");
      label(
        "committed",
        "OpAttempt receipt",
        committed.exists
          ? `${committed.key} · inc ${committed.inc} · ${committed.oid}`
          : "No committed attempt",
        [6.8, 0.91, 1.73],
      );
      const replayFault =
        broken("AttemptReplaySound") || replay === "conflict" || replay === "double_run";
      box(
        "replayOutcome",
        [1.35, 0.16, 0.55],
        [6.8, 0.4, 2.63],
        replayFault
          ? "alarm"
          : replay === "replay"
            ? "done"
            : replay === "ended"
              ? "caution"
              : "paper",
      );
      label("replayOutcome", "Attempt replay", outcomeName(replay), [6.8, 0.78, 2.8], replayFault);
      return;
    }

    const incarnation = s.incarnation as number;
    const domains = s.domains as Record<string, Record<string, number>>;
    const domainOrder = Object.keys(domains);
    const mentions = s.mentions as Record<string, string>;
    const log = s.lineageLog as Lineage[];
    const seen = s.seenLineageIds as string[];
    const apps = s.applications as string[];
    const held = s.held as Target;
    const address = s.address as Target | [string];
    const outcome = s.outcome as string;
    const observation = s.observation as [string, number | string];
    const priorLog = previous?.state.lineageLog as Lineage[] | undefined;
    const ingest =
      observation[0] === "ingest" ? (priorLog ?? log)[Number(observation[1]) - 1] : undefined;
    const priorDomains = previous?.state.domains as typeof domains | undefined;
    const dispatched = (previous?.state.held as Target | undefined)?.[0] ?? address[0];
    const domainFault = broken(
      "ActMutatesTarget",
      "RefusalHasNoEffect",
      "RekeyMovesTogether",
      "ProvenanceKeepsState",
      "NoDeliverClobber",
    );
    pillar("incarnation", incarnation);

    for (const [name, title, x] of [
      ["roster", "Host live roster", -5.5],
      ["sdkRoster", "SDK live roster", 5.5],
    ] as const) {
      const roster = s[name] as Record<
        string,
        { key: string; incarnationId: number; keyEpoch: number }
      >;
      const rows = Object.entries(roster);
      const stale = rows.some(([, row]) => row.incarnationId !== incarnation);
      box(name, [8.5, 0.25, 2.25], [x, 0.125, -5.05]);
      rows.forEach(([, row], i) =>
        box(
          name,
          [2.4, 0.22, 1.4],
          [x + (i - (rows.length - 1) / 2) * 2.65, 0.36, -5.05],
          row.incarnationId !== incarnation ? "alarm" : "paper",
        ),
      );
      label(
        name,
        title,
        rows
          .map(([oid, r]) => `${r.key} · ${formatFence([r.incarnationId, oid, r.keyEpoch])}`)
          .join(" / ") || "No open instances",
        [x, 0.88, -5.05],
        stale,
      );
    }

    const keys = Object.keys(mentions).sort();
    function badTray(domain: string, key: string) {
      if (!domainFault) return false;
      if (!priorDomains) {
        if (ingest) return key === ingest.fromKey || key === ingest.toKey;
        return key === dispatched && (!broken("ActMutatesTarget") || domain === "work");
      }
      const value = domains[domain][key];
      const old = priorDomains[domain]?.[key];
      if (ingest && broken("NoDeliverClobber") && key === ingest.toKey && old !== 0) return true;
      if (ingest && broken("RekeyMovesTogether")) {
        const expected =
          key === ingest.fromKey
            ? 0
            : key === ingest.toKey
              ? priorDomains[domain]?.[ingest.fromKey]
              : old;
        if (value !== expected) return true;
      }
      if (broken("ProvenanceKeepsState", "RefusalHasNoEffect") && value !== old) return true;
      return (
        broken("ActMutatesTarget") &&
        (key === dispatched ? domain === "work" && value === old : value !== old)
      );
    }
    keys.forEach((key, i) => {
      const x = (i - (keys.length - 1) / 2) * 5.2;
      const pitch = Math.min(1.14, 4.56 / domainOrder.length);
      domainOrder.forEach((domain, j) => {
        const col = x + (j - (domainOrder.length - 1) / 2) * pitch;
        const fault = badTray(domain, key);
        box("domains", [0.89 * pitch, 0.16, 1.05], [col, 0.08, -2.15], fault ? "alarm" : "slabAlt");
        for (let n = 0; n < domains[domain][key]; n++) {
          box(
            "domains",
            [0.68 * pitch, 0.09, 0.69],
            [col, 0.22 + n * 0.1, -2.15],
            fault ? "alarm" : domain === "work" || domain === "parked" ? "caution" : "paper",
          );
        }
      });
    });
    label(
      "domains",
      "Document key trays",
      keys
        .map(
          (key) =>
            `${key} · ${domainOrder.map((d) => `${domainNames.get(d) ?? d} ${domains[d][key]}`).join(" / ")}`,
        )
        .join(" · "),
      [0, 0.75, -2.15],
      domainFault,
    );

    const mentionFault = broken("MentionsStaySent", "MentionFollowsSaveAs");
    const mentionRows = Object.entries(mentions).map(([sent, stored]) => {
      const resolved = log.reduce(
        (key, e) =>
          seen.includes(e.lineageId) && e.kind === "save-as" && e.fromKey === key ? e.toKey : key,
        stored,
      );
      return { sent, stored, resolved };
    });
    box("mentions", [4.4, 0.23, 2.1], [-7.2, 0.115, 2.1]);
    mentionRows.forEach(({ sent, stored }, i) => {
      const fault = sent !== stored || (broken("MentionFollowsSaveAs") && observation[1] === sent);
      box(
        "mentions",
        [1.35, 0.12, 1.24],
        [-7.2 + (i - (mentionRows.length - 1) / 2) * 1.55, 0.29, 2.1],
        fault ? "alarm" : "paper",
      );
    });
    label(
      "mentions",
      "Sent mentions",
      mentionRows
        .map(
          ({ sent, stored, resolved }) =>
            `${sent}${sent === stored ? "" : ` stored as ${stored}`} → ${resolved}`,
        )
        .join(" / "),
      [-7.2, 0.77, 2.1],
      mentionFault,
    );

    const logFault = broken("LineageLogIsAppendOnly", "LineageInOrder", "SaveAsAdvancesEpoch");
    const appendFault = broken("LineageLogIsAppendOnly");
    rail("lineageLog", 5.8, appendFault ? "alarm" : log.length ? "pea" : "edgeSoft", false, -3.5);
    log.forEach((event, i) => {
      const outOfOrder =
        seen.includes(event.lineageId) &&
        log.some(
          (prior) =>
            before(prior, event) &&
            (!seen.includes(prior.lineageId) ||
              apps.indexOf(prior.lineageId) > apps.indexOf(event.lineageId)),
        );
      const [fromInc, fromId, fromEpoch] = event.fromFence;
      const [toInc, toId, toEpoch] = event.toFence;
      const badEpoch =
        event.kind === "save-as" &&
        (fromInc !== toInc || fromId !== toId || toEpoch !== fromEpoch + 1);
      const x = -3.5 + (i - (log.length - 1) / 2) * 2.7;
      const rewritten =
        appendFault &&
        priorLog?.[i] !== undefined &&
        JSON.stringify(priorLog[i]) !== JSON.stringify(event);
      box(
        "lineageLog",
        [1.55, 0.31, 0.92],
        [x, 0.45, 5.8],
        outOfOrder || badEpoch || rewritten ? "alarm" : "pea",
      );
      root.add(
        makeStrut(
          new THREE.Vector3(x - 0.55, 0.66, 5.8),
          new THREE.Vector3(x + 0.55, 0.66, 5.8),
          0.05,
          p.paper,
          p.edge,
          part("lineageLog"),
        ),
      );
    });
    label(
      "lineageLog",
      "Append-only lineage rail",
      log
        .map(
          (e) =>
            `${e.lineageId} · ${lineageName.get(e.kind) ?? e.kind} · ${e.fromKey} → ${e.toKey}`,
        )
        .join(" / ") || "No lineage emitted",
      [-3.5, 0.98, 5.8],
      logFault,
    );
    box("seenLineageIds", [2.5, 0.24, 1.22], [2.15, 0.12, 5.8], seen.length ? "pea" : "slab");
    label("seenLineageIds", "Lineage seen", seen.join(", ") || "None", [2.15, 0.65, 5.8]);
    const repeated = broken("RekeyExactlyOnce");
    box("applications", [4.65, 0.24, 1.22], [6.65, 0.12, 5.8], "slab");
    apps.forEach((entry, i) =>
      box(
        "applications",
        [0.75, 0.2, 0.66],
        [6.65 + (i - (apps.length - 1) / 2) * 0.94, 0.33, 5.8],
        apps.indexOf(entry) < i ? "alarm" : "done",
      ),
    );
    label(
      "applications",
      "Application order",
      apps.join(" → ") || "None",
      [6.65, 0.74, 5.8],
      repeated,
    );

    const addressFault = address.length > 1 || broken("NoFenceInAddress", "MentionFollowsSaveAs");
    box("address", [3.45, 0.25, 1.2], [5.8, 0.125, 2.7], addressFault ? "alarm" : "paper");
    label(
      "address",
      "Document address",
      address.length === 2
        ? `${address[0]} · contains fence ${formatFence(address[1])}`
        : address.length
          ? `${address[0]} · key only`
          : "No address",
      [5.8, 0.68, 2.7],
      addressFault,
    );

    const fence = held[1];
    const liveRow =
      fence &&
      (s.roster as Record<string, { key: string; incarnationId: number; keyEpoch: number }>)[
        fence[1]
      ];
    const current =
      liveRow &&
      liveRow.key === held[0] &&
      liveRow.incarnationId === fence[0] &&
      liveRow.keyEpoch === fence[2];
    if (fence) cartridge("held", current ? "host" : "caution", 3.1);
    label(
      "held",
      "Held target",
      fence ? `${held[0]} · ${formatFence(fence)}` : "No target held",
      [0, 0.9, 3.35],
    );
    const resultFault = gateFault || broken("MentionFollowsSaveAs", "ActMutatesTarget");
    const resultInk = resultFault
      ? "alarm"
      : outcome === "applied"
        ? "done"
        : outcome === "found"
          ? "host"
          : outcome === "idle"
            ? "slab"
            : "caution";
    box("outcome", [0.96, 0.13, 0.48], [0, 0.32, 0.92], resultInk);
    label("outcome", "OpenFence Scanner Gate", outcomeName(outcome), [0, 2.88, 2.05], resultFault);
  }

  let elapsed = 0;
  let latest: TlcSnapshot | undefined;
  let predecessor: TlcSnapshot | undefined;
  let signature = "";
  const layout: WorldLayout = {
    id,
    topologyKey: id,
    root,
    presets: {
      iso: { pos: [9, 20, 27], target: [0, 0.45, 0] },
      top: { pos: [0, 33, 0.01], target: [0, 0, 0] },
      front: { pos: [0, 8, 32], target: [0, 0.9, 0] },
      revits: { pos: [5, 10, 15], target: [0, 0.65, -3.65] },
    },
    applyState(snap, p) {
      const next = JSON.stringify([
        snap.cfg,
        snap.initIndex,
        snap.stepIndex,
        snap.state,
        snap.invariants,
        snap.impliedActions,
        p,
      ]);
      if (signature === next) return;
      signature = next;
      if (
        latest &&
        latest.cfg === snap.cfg &&
        latest.initIndex === snap.initIndex &&
        latest.stepIndex + 1 === snap.stepIndex
      ) {
        predecessor = latest;
      } else if (!latest || latest.stepIndex !== snap.stepIndex || latest.state !== snap.state) {
        predecessor = undefined;
      }
      latest = snap;
      elapsed = 0;
      project(snap, p, predecessor);
    },
    tick(_motionTimeSec, _wallTimeSec, dt, paused) {
      if (paused) return;
      elapsed += dt;
      for (const move of motions) move(elapsed);
    },
    getLabels: () => [...labels.values()],
    getPartPosition(partId) {
      const label = labels.get(partId);
      return label ? new THREE.Vector3(...label.worldPos) : null;
    },
    dispose: clear,
  };
  layout.applyState(snapshot, palette);
  return layout;
}
