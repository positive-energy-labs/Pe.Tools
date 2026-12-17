/**
 * One crossing of one host-bound picture. Opened by `{ask}` it resolves ONE `space.query` scene
 * answer from the host (binding picture digest, selection, and omissions as one unit), lets the
 * person orbit, cut, pick a subject face and an obstruction point, sweep through Pe.Space, and pin;
 * opened by `{pin}` it shows what was pinned with every missing or corrupt retained input named,
 * and allows re-sweeping without hiding the fresh sweep behind the saved measurement.
 */
import { useRouter } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import type { SceneSection, spacePinReadSchema } from "@pe/host-contracts/agent";
import { Button, Input, OutcomeLine, Switcher } from "@pe/ui/write";
import { inkOf } from "@pe/web-kernel/scene/ink";
import { markFrame, markLines } from "@pe/web-kernel/scene/marks";
import { boundsOfInstances, frame, type OrbitViewport } from "@pe/web-kernel/scene/orbit";
import { fitSection, sectionVolume } from "@pe/web-kernel/scene/section";
import type { Layer3D } from "@pe/web-kernel/scene/types";
import type { z } from "zod";
import { peClient } from "#/host/pe-client";
import { navigateAddress, useAddressVisit } from "#/route/url";
import { useLiveOrbit } from "#/scene/live-orbit";
import { designAsk, designKey, useDesign } from "#/scene/design";
import { DesignBar } from "#/scene/design-switch";
import { proposalsOf, useProposedLook } from "#/scene/proposed";
import { Scene3D } from "#/scene/scene3d";
import { askSpace, useSceneSource, type SceneAsk, type SpaceAsk } from "#/scene/scene-source";
import {
  distanceWords,
  freeAirStart,
  measurementLabel,
  obstructionKey,
  omissionsOf,
  pathLength,
  pinContent,
  pointAt,
  sweepAnswerSchema,
  sweepQuestion,
  sweptMeasurement,
  type Measurement,
  type Omission,
  type PinContent,
  type PinSelection,
  type Point,
  type SweepAnswer,
  type SweptProfile,
  type ViewState,
} from "./frame";

export type CrossingAddress = { pin: string } | { ask: SpaceAsk & { question: { kind: "scene" } } };
type PinRead = z.output<typeof spacePinReadSchema>;
/** A pick's face normal; none on a section cap, which cannot start a crossing (no outward side). */
type Picked = { point: Point; normal: Point | null; key: string };
type Gap = { kind?: unknown; reason?: unknown };
/** One sweep of one question; `asks` counts presses so a re-sweep is a new answer, not a stale one. */
type Swept = { key: string; asks: number; answer?: SweepAnswer; gap?: Gap; error?: unknown };
const CUT_PADDING_FT = 3;
const PROFILE: SweptProfile = { widthFt: 1, heightFt: 1, clearanceFt: 0 };
const feet = (n: number) => `${n.toFixed(3)} ft`;
const message = (e: unknown) => (e instanceof Error ? e.message : JSON.stringify(e));

function usePin(id: string | null) {
  const [state, setState] = useState<{ id: string; read?: PinRead; error?: unknown } | null>(null);
  useEffect(() => {
    if (!id) return;
    let live = true;
    peClient
      .call("space.pin-read", { params: { id } })
      .then((read) => live && setState({ id, read }))
      .catch((error: unknown) => live && setState({ id, error }));
    return () => {
      live = false;
    };
  }, [id]);
  return state?.id === id ? state : null;
}

export function Crossing({ address }: { address: CrossingAddress }) {
  const router = useRouter();
  const visit = useAddressVisit();
  const pinId = "pin" in address ? address.pin : null;
  const pinned = usePin(pinId);
  const saved = pinned?.read?.pin ?? null;
  // The one design selection: an opened question is asked of it; a pin keeps its observed bytes.
  const design = useDesign();
  const proposed = design.kind === "proposed";

  const sceneAsk = useMemo<SceneAsk | null>(() => {
    if (!("ask" in address)) return saved?.scene ? { kind: "digest", id: saved.scene } : null;
    const request = designAsk(design, address.ask);
    return request
      ? {
          kind: "query",
          revision: `dated:${designKey(design)}`,
          request,
        }
      : null;
  }, [address, saved?.scene, design]);
  const scene = useSceneSource(sceneAsk);
  const meshes = scene.meshes;
  const drawn = scene.receipt?.selection ?? null;
  const proposals = useMemo(() => proposalsOf(scene.metadata), [scene.metadata]);
  const look = useProposedLook(proposals, undefined, undefined);
  const sceneId = saved?.scene ?? scene.receipt?.id ?? null;
  const selection: PinSelection | null =
    saved?.selection ??
    (scene.receipt?.basis && scene.receipt?.observationIds?.length
      ? { basis: scene.receipt.basis, observationIds: [...scene.receipt.observationIds] }
      : null);

  // Interactive state, replaced wholesale by a pin on reopen.
  const [picks, setPicks] = useState<Picked[]>([]);
  const [cut, setCut] = useState<SceneSection | null>(null);
  const [view, setView] = useState<ViewState>({ hidden: new Set(), isolated: null });
  const subject = saved?.subject ?? picks[0]?.key ?? null;
  const [profile, setProfile] = useState<SweptProfile>(PROFILE);
  const used = saved?.measurement.by === "host" ? saved.measurement.clearance : profile;
  // Start in free air off the subject's outward face normal so the swept volume never begins inside it.
  const path = useMemo<Point[] | null>(
    () =>
      saved
        ? saved.path.map(([x, y, z]) => [x, y, z] as const)
        : picks[0]?.normal && picks[1]
          ? [freeAirStart({ point: picks[0].point, normal: picks[0].normal }, used), picks[1].point]
          : null,
    [saved, picks, used],
  );
  const length = path ? pathLength(path) : 0;
  const stationFt = saved?.stationFt ?? length / 2;
  const section = saved?.section ?? cut;
  // A pin's saved bytes are observed reality: a proposed sweep over them would answer one design
  // under the picture of another, so it is refused by name instead.
  const designRefusal =
    saved && proposed ? "A pin shows observed reality; open its question to ask a design" : null;
  const ask = useMemo(
    () =>
      selection && path && length > 0 && !designRefusal
        ? designAsk(design, { ...selection, question: sweepQuestion(path, used) })
        : null,
    [selection, path, length, used, design, designRefusal],
  );
  const askKey = ask && JSON.stringify(ask);
  // One answer per question and design: returning to a design shows its answer again, unchanged.
  const [swept, setSwept] = useState<Readonly<Record<string, Swept>>>({});
  const sweep = askKey ? (swept[askKey] ?? null) : null;
  const runSweep = async () => {
    if (!ask || !askKey) return;
    const asks = (sweep?.asks ?? 0) + 1;
    const keep = (next: Swept) => setSwept((before) => ({ ...before, [askKey]: next }));
    keep({ key: askKey, asks });
    try {
      const result = await askSpace(ask);
      keep(
        result.status === "answered"
          ? { key: askKey, asks, answer: sweepAnswerSchema.parse(result.answer) }
          : { key: askKey, asks, gap: result.gap ?? {} },
      );
    } catch (error) {
      keep({ key: askKey, asks, error });
    }
  };
  // Fresh sweep always surfaces over saved measurement so re-sweeping a pin is never hidden.
  const measurement: Measurement | null = sweep?.answer
    ? sweptMeasurement(sweep.answer, used)
    : (saved?.measurement ?? null);
  const blocking = useMemo(
    () =>
      measurement && measurement.by === "host"
        ? sweepAnswerSchema.shape.obstructions.parse(measurement.obstructions)
        : [],
    [measurement],
  );
  const omissions = useMemo<readonly Omission[]>(
    () =>
      (saved?.omissions as Omission[] | undefined) ??
      (scene.receipt?.omissions.length
        ? scene.receipt.omissions
        : scene.metadata
          ? omissionsOf(scene.metadata)
          : []),
    [saved, scene.receipt, scene.metadata],
  );

  const focus = useMemo(
    () => (meshes ? boundsOfInstances(meshes, (i) => i.focus) : null),
    [meshes],
  );
  const anchor = useMemo(
    () =>
      meshes
        ? ((subject ? boundsOfInstances(meshes, (i) => i.key === subject) : null) ??
          focus ??
          meshes.bounds)
        : null,
    [meshes, subject, focus],
  );
  const [aspect, setAspect] = useState(1);
  const fitted = useMemo(
    () => (meshes ? frame(meshes.bounds, focus ?? meshes.bounds, undefined, aspect) : null),
    [meshes, focus, aspect],
  );
  const scope = `${pinId ?? ""}:${sceneId ?? ""}`;
  const [pose, setPose] = useState<{ scope: string; value: OrbitViewport } | null>(null);
  const orbit = useLiveOrbit(
    pose?.scope === scope ? pose.value : (saved?.camera ?? fitted),
    (value) => setPose({ scope, value }),
    `${scope}:${saved ? "pin" : "open"}`,
  );
  const camera = pose?.scope === scope ? pose.value : (saved?.camera ?? fitted);
  const clipVolume = useMemo(
    () => (meshes ? sectionVolume(section, meshes.bounds) : null),
    [section, meshes],
  );
  const layers = useMemo<Layer3D[] | undefined>(() => {
    if (!path) return look.layers.length ? look.layers : undefined;
    const station = pointAt(path, stationFt);
    const edges = path.slice(1).map((p, i) => [path[i]!, p] as [Point, Point]);
    const tick: [Point, Point] = [station, [station[0], station[1], station[2] + 0.5]];
    return [
      {
        key: `crossing:${JSON.stringify(path)}:${stationFt}`,
        build: (group) => group.add(markLines([...edges, tick], inkOf("ink"), { weight: 2 })),
        frame: markFrame,
      },
      ...look.layers,
    ];
  }, [path, stationFt, look.layers]);

  const [pinning, setPinning] = useState<{ busy: boolean; error?: unknown }>({ busy: false });
  const content: PinContent | null =
    !saved &&
    !proposed &&
    drawn?.origin !== "proposed" &&
    selection &&
    sceneId &&
    subject &&
    path &&
    length > 0 &&
    sweep?.answer &&
    section &&
    camera
      ? pinContent({
          selection,
          scene: sceneId,
          subject,
          path,
          stationFt,
          section,
          camera,
          profile,
          omissions,
        })
      : null;
  const refusal = saved
    ? "Already pinned"
    : proposed || drawn?.origin === "proposed"
      ? "A proposed design is never pinned as observed reality"
      : !meshes
        ? "No picture yet"
        : picks.length < 1
          ? "Pick the subject, then the obstruction"
          : !picks[0]?.normal
            ? "Start on an uncut subject face, not a section cap"
            : picks.length < 2
              ? "Pick the obstruction"
              : !sweep?.answer
                ? "Sweep through the engine before pinning"
                : !section
                  ? "Cut the picture to pin its section"
                  : pinning.busy
                    ? "Pinning"
                    : null;
  const pin = async () => {
    if (!content) return;
    setPinning({ busy: true });
    const pressed = visit();
    try {
      const made = await peClient.call("space.pin", { body: content });
      await navigateAddress(pressed, router, {
        to: "/crossing",
        search: { pin: made.id, ask: undefined },
      });
      setPinning({ busy: false });
    } catch (error) {
      setPinning({ busy: false, error });
    }
  };

  const gaps = pinned?.read?.gaps ?? [];
  const metName = (blocking[0] && obstructionKey(blocking[0])) ?? null;
  const status = pinned?.error
    ? `pin: ${message(pinned.error)}`
    : scene.error
      ? `scene: ${message(scene.error)}`
      : pinning.error
        ? `pin refused: ${message(pinning.error)}`
        : sweep?.error
          ? `sweep: ${message(sweep.error)}`
          : sweep?.gap
            ? `sweep gap: ${String(sweep.gap.kind ?? "unknown")} ${String(sweep.gap.reason ?? "")}`.trim()
            : null;
  return (
    <div
      data-crossing={saved ? "pinned" : "open"}
      data-scene={sceneId ?? ""}
      aria-busy={scene.pending || (!!pinId && !pinned) || undefined}
      className="flex h-full min-h-0 flex-col"
    >
      <DesignBar
        document={
          ("ask" in address ? (address.ask.documentKey ?? address.ask.basis?.key) : null) ??
          scene.receipt?.basis?.key ??
          saved?.selection.basis.key ??
          null
        }
        // The host refuses to pin a proposed picture (`space.pin-alternative`): a pin is observed.
        drawn={saved ? { origin: "observed" } : drawn}
        refusal={designRefusal}
      />
      <div className="flex flex-wrap items-center gap-2 p-2">
        <Switcher
          label="Section"
          value={section ? section.kind : "none"}
          options={[
            { value: "none", label: "none", hint: "No section" },
            { value: "box", label: "box", hint: `Box ${CUT_PADDING_FT} ft around the subject` },
            { value: "plane", label: "plane", hint: "Keep below the subject's middle" },
          ]}
          onChange={(kind) =>
            !saved &&
            anchor &&
            setCut(
              kind === "box"
                ? fitSection(anchor, CUT_PADDING_FT)
                : kind === "plane"
                  ? {
                      kind: "plane",
                      axis: "z",
                      offset: (anchor.minZ + anchor.maxZ) / 2,
                      keep: "below",
                    }
                  : null,
            )
          }
        />
        <Button
          label={picks.length ? "Clear picks" : "Pick on the picture"}
          refusal={
            saved ? "Pinned crossings are read-only" : picks.length ? null : "Nothing picked"
          }
          onPress={() => setPicks([])}
        />
        <Button
          label={metName && view.hidden.has(metName) ? "Show obstruction" : "Hide obstruction"}
          refusal={metName ? null : "No obstruction met"}
          onPress={() => {
            if (!metName) return;
            const hidden = new Set(view.hidden);
            if (!hidden.delete(metName)) hidden.add(metName);
            setView({ ...view, hidden });
          }}
        />
        {(["widthFt", "heightFt", "clearanceFt"] as const).map((field) => (
          <Input
            key={field}
            type="number"
            min={0}
            step={0.25}
            disabled={!!saved}
            aria-label={`Sweep ${field.replace("Ft", "")} (ft)`}
            className="w-16"
            value={used[field]}
            onChange={(e) => setProfile({ ...profile, [field]: Number(e.target.value) })}
          />
        ))}
        <Button
          label={sweep?.answer ? "Sweep again" : "Sweep"}
          refusal={
            ask
              ? sweep && !sweep.answer && !sweep.gap && !sweep.error
                ? "Sweeping"
                : null
              : "Pick a path first"
          }
          onPress={runSweep}
        />
        <Button kind="commit" label="Pin crossing" refusal={refusal} onPress={pin} />
        {status ? <OutcomeLine kind="error" text={status} /> : null}
      </div>
      <dl
        className="grid gap-x-3 px-2 pb-2 text-small"
        style={{ gridTemplateColumns: "max-content 1fr" }}
      >
        <dt>Subject</dt>
        <dd data-crossing-subject className="font-mono">
          {subject ?? "pick a point on the subject"}
        </dd>
        <dt>Path</dt>
        <dd data-crossing-path={JSON.stringify(path)} className="font-mono">
          {path ? `${feet(length)}, station ${feet(stationFt)}` : "pick the obstruction"}
        </dd>
        <dt>Measurement</dt>
        <dd data-crossing-measurement={JSON.stringify(measurement)}>
          {measurement && path ? (
            <MeasurementLine label={measurementLabel(measurement, path)} />
          ) : sweep?.gap ? (
            <span data-tone="caution">
              gap ({String(sweep.gap.kind ?? "unknown")}): {String(sweep.gap.reason ?? "")}
            </span>
          ) : (
            "sweep to ask the engine"
          )}
        </dd>
        <dt>Obstructions</dt>
        <dd
          data-crossing-sweep={JSON.stringify(
            sweep && { asks: sweep.asks, answer: sweep.answer ?? null, gap: sweep.gap ?? null },
          )}
          data-crossing-obstructions={JSON.stringify(blocking.map(obstructionKey))}
          className="font-mono"
        >
          {blocking.length
            ? blocking
                .map(
                  (o) =>
                    `${o.handle?.proposal ? `${o.subject.subjectUniqueId ? obstructionKey(o) : "added shape"} (proposed: ${o.handle.proposal})` : obstructionKey(o)}${distanceWords(o.distanceFt)}`,
                )
                .join(" / ")
            : measurement && measurement.by === "host"
              ? "none named by the engine"
              : "sweep to ask the engine"}
        </dd>
        {proposals.size ? (
          <>
            <dt>Proposed</dt>
            <dd
              data-crossing-proposals={JSON.stringify([...proposals.values()])}
              className="font-mono"
            >
              {[...proposals.values()]
                .map(
                  (p) =>
                    `${p.edit}: ${p.subject ? `${p.category} ${p.subject} as proposed` : `added ${p.category}`}`,
                )
                .join(" / ")}
            </dd>
          </>
        ) : null}
        <dt>Omissions</dt>
        <dd data-crossing-omissions={JSON.stringify(omissions)}>
          {omissions.length
            ? omissions
                .map(
                  (o) =>
                    `${o.reason} ×${o.count} ${o.placement.linkUniqueId ? `link ${o.placement.linkUniqueId}` : "host"}`,
                )
                .join(" / ") + " (unread, never clear)"
            : "none recorded"}
        </dd>
        {pinId ? (
          <>
            <dt>Retained inputs</dt>
            <dd data-crossing-gaps={JSON.stringify(gaps)}>
              {gaps.length ? (
                <span role="alert" data-tone="caution">
                  {gaps.map((g) => `${g.role} ${g.sha256.slice(0, 8)} ${g.reason}`).join(" / ")}
                </span>
              ) : pinned?.read ? (
                "all present"
              ) : (
                "reading"
              )}
            </dd>
          </>
        ) : null}
      </dl>
      <div
        data-crossing-camera={JSON.stringify(camera)}
        data-crossing-section={JSON.stringify(section)}
        className="flex min-h-0 flex-1 flex-col"
      >
        <Scene3D
          readout={null}
          className="flex-1"
          meshes={meshes}
          orbit={orbit}
          contextMode="glass"
          paintOf={look.paintOf}
          kinds={look.kinds}
          clipVolume={clipVolume}
          layers={layers}
          hidden={view.hidden}
          isolated={view.isolated}
          selected={subject ? new Set([subject]) : undefined}
          lit={blocking.length ? new Set(blocking.map(obstructionKey)) : undefined}
          onProject={(_project, size) => {
            const ratio = Math.round((size.width / size.height) * 100) / 100;
            if (size.height && ratio !== aspect) setAspect(ratio);
          }}
          onPick={(hit) => {
            if (saved || !hit) return;
            const [x = 0, y = 0, z = 0] = hit.point;
            const normal = hit.normal
              ? ([hit.normal[0], hit.normal[1], hit.normal[2]] as const)
              : null;
            const next: Picked = { point: [x, y, z] as const, normal, key: hit.instance.key };
            setPicks((before) => (before.length >= 2 ? [next] : [...before, next]));
          }}
        />
      </div>
    </div>
  );
}

/** What was checked, in its own tone: the path and its profile, never "subject clear". */
const MeasurementLine = ({ label }: { label: ReturnType<typeof measurementLabel> }) => (
  <span data-tone={label.tone}>{label.text}</span>
);
