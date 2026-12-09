import { formatForDisplay, useHotkeys } from "@tanstack/react-hotkeys";
import type { Hotkey, PunctuationKey } from "@tanstack/react-hotkeys";
import type { RefObject } from "react";
import { press, type CommandName } from "./command.ts";

/** A chord presses a command name (the same door as the pointer) or runs a local callback. */
// The library's type refuses Shift with punctuation; its matcher reads such a chord by key position (`code`).
type Chord = Hotkey | `Mod+Shift+${PunctuationKey}`;
export type Key = { chord: Chord; label: string } & ({ name: CommandName } | { run: () => void });

/**
 * One door for keys. `scope` is a pane element, or the document when omitted. Inputs are ignored
 * unless `ignoreInputs: false`, for every chord alike (the library's default varies by chord).
 */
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
