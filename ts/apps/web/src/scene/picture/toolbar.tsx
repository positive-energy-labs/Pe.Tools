import type { PicturePage } from "@pe/host-contracts/agent";
import { Menu, useCollection } from "@pe/ui/list";
import { Key as Chord } from "@pe/ui/teach";
import { Button, Switcher, useKeys, type Key } from "@pe/ui/write";
import { SelectionBoxButton } from "@pe/web-kernel/revit/element-menu";
import { observedElements, type useNativeObservation } from "@pe/web-kernel/revit/observation";
import type { LayerOption, PictureContent } from "@pe/web-kernel/scene/picture/content";
import type { ReactNode, RefObject } from "react";
import { pictureModes } from "#/scene/stage-teaching";
import type { PictureFloater } from "./floaters";

type Toggle = { key: string; label: string; chord?: string; on?: boolean; open?: boolean };

/** Layers or floaters as one checkable menu in the head: each row toggles one, its chord beside it. */
function Toggles(p: { label: string; items: readonly (Toggle & { toggle: () => void })[] }) {
  const on = p.items.filter((i) => i.on ?? i.open).map((i) => i.key);
  const of = useCollection({
    nodes: p.items.map((item) => ({ key: item.key, item })),
    text: (i) => i.label,
    selection: "many",
    selected: new Set(on),
    onPick: (key) => p.items.find((i) => i.key === key)?.toggle(),
  });
  if (!p.items.length) return null;
  return (
    <Menu
      {...{ of, label: p.label }}
      row={(i) => ({ title: i.label, trail: i.chord && <Chord chord={i.chord} /> })}
      trigger={(t) => (
        <Button {...t} kind="quiet" label={p.label}>
          {`${p.label} ${on.length}/${p.items.length}`}
        </Button>
      )}
    />
  );
}

export function usePictureChords<L extends string, F extends string>(opts: {
  flat: PictureContent<L, F>["flat"];
  swap: () => void;
  layerOptions: readonly LayerOption<L>[];
  toggleLayerKey: (key: L) => void;
  floaters: readonly PictureFloater[];
  stageScope: RefObject<HTMLElement | null>;
}) {
  const { flat, swap, layerOptions, toggleLayerKey, floaters, stageScope } = opts;
  // The picture's own chords answer while focus is in the picture, like the stage's.
  const chords: (Key & { chord: string; says: string; run: () => void })[] = [
    ...(flat
      ? [{ chord: "S" as const, label: "swap pictures", says: "swap the two pictures", run: swap }]
      : []),
    ...layerOptions.flatMap((o) =>
      o.chord
        ? [
            {
              chord: o.chord,
              label: o.label,
              says: o.says ?? o.label,
              run: () => toggleLayerKey(o.key),
            },
          ]
        : [],
    ),
    ...floaters.flatMap((f) =>
      f.chord ? [{ chord: f.chord, label: f.label, says: f.label, run: f.toggle }] : [],
    ),
  ];
  useKeys(chords, stageScope);
  return chords;
}

export function PictureToolbarActions<L extends string, F extends string>(opts: {
  pickedId: number | null;
  observation: ReturnType<typeof useNativeObservation>;
  goTo: ReactNode;
  extraActions: ReactNode;
  flat: PictureContent<L, F>["flat"];
  picture: PicturePage<L, F>["picture"];
  onPicture: (picture: PicturePage<L, F>["picture"]) => void;
  layerOptions: readonly LayerOption<L>[];
  visibleLayers: readonly L[];
  toggleLayerKey: (key: L) => void;
  floaters: readonly PictureFloater[];
}) {
  const {
    pickedId,
    observation,
    goTo,
    extraActions,
    flat,
    picture,
    onPicture,
    layerOptions,
    visibleLayers,
    toggleLayerKey,
    floaters,
  } = opts;

  return (
    <span className="flex shrink-0 items-center gap-1 whitespace-nowrap *:shrink-0">
      {pickedId != null ? (
        <SelectionBoxButton target={observedElements(observation, [pickedId])} />
      ) : null}
      {goTo}
      {extraActions}
      {flat ? (
        <Switcher
          label="picture"
          value={picture as string}
          options={pictureModes(flat).map((o) => ({
            value: o.key,
            label: o.label,
            hint: o.says,
          }))}
          onChange={(key) => onPicture(key as typeof picture)}
        />
      ) : null}
      <Toggles
        label="layers"
        items={layerOptions.map((o) => ({
          ...o,
          on: visibleLayers.includes(o.key),
          toggle: () => toggleLayerKey(o.key),
        }))}
      />
      <Toggles label="floaters" items={floaters} />
    </span>
  );
}
