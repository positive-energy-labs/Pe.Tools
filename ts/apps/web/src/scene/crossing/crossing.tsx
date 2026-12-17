/**
 * One crossing of one dated picture. Opened by `{selection, scene}` it lets the person orbit, cut,
 * pick a subject point and an obstruction point, and pin what they see; opened by `{pin}` it shows
 * exactly what was pinned (subject, path, station, section, camera, measurement, omissions) with
 * every missing or corrupt retained input named. Missing sources are omissions, never clearance; a
 * sampled gap is never drawn as a verdict.
 */
import { useRouter } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import type { SceneSection, spacePinReadSchema } from "@pe/host-contracts/agent";
import { Button, OutcomeLine, Switcher } from "@pe/ui/write";
import { inkOf } from "@pe/web-kernel/scene/ink";
import { markFrame, markLines } from "@pe/web-kernel/scene/marks";
import { boundsOfInstances, frame, type OrbitViewport } from "@pe/web-kernel/scene/orbit";
import { fitSection, sectionVolume } from "@pe/web-kernel/scene/section";
import type { Layer3D } from "@pe/web-kernel/scene/types";
import type { z } from "zod";
import { peClient } from "#/host/pe-client";
import { navigateAddress, useAddressVisit } from "#/route/url";
import { useLiveOrbit } from "#/scene/live-orbit";
import { Scene3D } from "#/scene/scene3d";
import { useSceneSource } from "#/scene/scene-source";
import {
  omissionsOf,
  pinContent,
  type Omission,
  type PinContent,
  type PinSelection,
  type ViewState,
} from "./frame";
import { pathLength, pointAt, sampleCrossing, type CrossingSample, type Point } from "./measure";

export type CrossingAddress = { pin: string } | { selection: PinSelection; scene: string };
type PinRead = z.output<typeof spacePinReadSchema>;
type Picked = { point: Point; key: string };
const CUT_PADDING_FT = 3;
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
  const sceneId = saved?.scene ?? ("scene" in address ? address.scene : null);
  const scene = useSceneSource(sceneId ? { kind: "digest", id: sceneId } : null);
  const meshes = scene.meshes;

  // Interactive state, replaced wholesale by a pin on reopen.
  const [picks, setPicks] = useState<Picked[]>([]);
  const [cut, setCut] = useState<SceneSection | null>(null);
  const [view, setView] = useState<ViewState>({ hidden: new Set(), isolated: null });
  const subject = saved?.subject ?? picks[0]?.key ?? null;
  const path = useMemo<Point[] | null>(
    () =>
      saved
        ? saved.path.map(([x, y, z]) => [x, y, z] as const)
        : picks.length === 2
          ? picks.map((p) => p.point)
          : null,
    [saved, picks],
  );
  const length = path ? pathLength(path) : 0;
  const stationFt = saved?.stationFt ?? length / 2;
  const section = saved?.section ?? cut;
  // Sampled from the scene alone: hiding or isolating changes what is drawn, never this.
  const sample = useMemo(
    () => (meshes && subject && path && length > 0 ? sampleCrossing(meshes, subject, path) : null),
    [meshes, subject, path, length],
  );
  const measurement = saved?.measurement ?? sample;
  const omissions = useMemo<readonly Omission[]>(
    () =>
      (saved?.omissions as Omission[] | undefined) ??
      (scene.metadata ? omissionsOf(scene.metadata) : []),
    [saved, scene.metadata],
  );

  const focus = useMemo(
    () => (meshes ? boundsOfInstances(meshes, (i) => i.focus) : null),
    [meshes],
  );
  // What a cut is fitted around: the picked subject, else the picture's focus, else all of it.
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
  // The committed pose (a gesture's end), so a moving camera re-renders nothing here.
  const camera = pose?.scope === scope ? pose.value : (saved?.camera ?? fitted);
  const clipVolume = useMemo(
    () => (meshes ? sectionVolume(section, meshes.bounds) : null),
    [section, meshes],
  );
  const layers = useMemo<Layer3D[] | undefined>(() => {
    if (!path) return undefined;
    const station = pointAt(path, stationFt);
    const edges = path.slice(1).map((p, i) => [path[i]!, p] as [Point, Point]);
    const tick: [Point, Point] = [station, [station[0], station[1], station[2] + 0.5]];
    return [
      {
        key: `crossing:${JSON.stringify(path)}:${stationFt}`,
        build: (group) => group.add(markLines([...edges, tick], inkOf("ink"), { weight: 2 })),
        frame: markFrame,
      },
    ];
  }, [path, stationFt]);

  const [pinning, setPinning] = useState<{ busy: boolean; error?: unknown }>({ busy: false });
  const content: PinContent | null =
    !saved && "selection" in address && sceneId && subject && path && sample && section && camera
      ? pinContent({
          selection: address.selection,
          scene: sceneId,
          subject,
          path,
          stationFt,
          section,
          camera,
          sample,
          omissions,
        })
      : null;
  const refusal = saved
    ? "Already pinned"
    : !meshes
      ? "No picture yet"
      : picks.length < 2
        ? "Pick the subject, then the obstruction"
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
        search: { pin: made.id, scene: undefined, selection: undefined },
      });
      setPinning({ busy: false });
    } catch (error) {
      setPinning({ busy: false, error });
    }
  };

  const gaps = pinned?.read?.gaps ?? [];
  const metName = sample?.met ?? null;
  const status = pinned?.error
    ? `pin: ${message(pinned.error)}`
    : scene.error
      ? `scene: ${message(scene.error)}`
      : pinning.error
        ? `pin refused: ${message(pinning.error)}`
        : null;
  return (
    <div
      data-crossing={saved ? "pinned" : "open"}
      data-scene={sceneId ?? ""}
      aria-busy={scene.pending || (!!pinId && !pinned) || undefined}
      className="flex h-full min-h-0 flex-col"
    >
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
          {measurement ? <MeasurementLine measurement={measurement} /> : "none"}
        </dd>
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
          // Glass, not lines: an obstruction is usually context, and lines-mode creases take no pick.
          contextMode="glass"
          clipVolume={clipVolume}
          layers={layers}
          hidden={view.hidden}
          isolated={view.isolated}
          selected={subject ? new Set([subject]) : undefined}
          onProject={(_project, size) => {
            const ratio = Math.round((size.width / size.height) * 100) / 100;
            if (size.height && ratio !== aspect) setAspect(ratio);
          }}
          onPick={(hit) => {
            if (saved || !hit) return;
            const [x = 0, y = 0, z = 0] = hit.point;
            const next = { point: [x, y, z] as const, key: hit.instance.key };
            setPicks((before) => (before.length >= 2 ? [next] : [...before, next]));
          }}
        />
      </div>
    </div>
  );
}

/**
 * A caller's sample is an estimate in caution tone, never a verdict. Only the host's replay of a
 * clearance question gives a full verdict; its `unknown` stays caution, and no value means no surface
 * came within the clearance, not zero.
 */
function MeasurementLine({
  measurement,
}: {
  measurement: PinRead["pin"]["measurement"] | CrossingSample;
}) {
  if (!("by" in measurement) || measurement.by === "caller")
    return (
      <span data-tone="caution">
        <span className="font-mono">{feet(measurement.valueFt)}</span> sampled gap (
        {measurement.method}), not a clearance verdict
      </span>
    );
  if (measurement.verdict === "unknown")
    return <span data-tone="caution">host clearance replay could not decide</span>;
  return (
    <span data-tone="done">
      host clearance replay: {measurement.verdict === "full-clear" ? "clear" : "blocked"}
      {measurement.valueFt == null ? null : (
        <>
          , nearest <span className="font-mono">{feet(measurement.valueFt)}</span>
        </>
      )}
    </span>
  );
}
