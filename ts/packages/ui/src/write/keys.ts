import { formatForDisplay, useHotkeys } from "@tanstack/react-hotkeys";
import type { Hotkey, PunctuationKey } from "@tanstack/react-hotkeys";
import type { RefObject } from "react";
import { press, type CommandName } from "./command.ts";

type Chord = Hotkey | `Mod+Shift+${PunctuationKey}`;
export type Key = { chord: Chord; label: string } & ({ name: CommandName } | { run: () => void });

export const useKeys = (
  keys: readonly Key[],
  scope?: RefObject<HTMLElement | null>,
  o: { ignoreInputs?: boolean; enabled?: boolean } = {},
) =>
  useHotkeys(
    keys.map((k) => ({
      hotkey: k.chord as Hotkey,
      callback: () => ("name" in k ? void press(k.name, "human") : k.run()),
      options: { meta: { name: k.label } },
    })),
    { ignoreInputs: true, ...o, target: scope },
  );

export const chordLabel = (chord: string) => formatForDisplay(chord);
