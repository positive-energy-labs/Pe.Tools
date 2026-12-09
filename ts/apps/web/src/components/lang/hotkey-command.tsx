import { Key } from "@pe/ui/teach";
import { Button } from "@pe/ui/write";
import "#/ui.css";

/** A press that names its chord beside its word. The caller binds the chord (write's `useKeys`). */
export const HotkeyCommand = (p: {
  label: string;
  word?: string;
  hotkey: string;
  invoke: () => void;
  hint?: string;
}) => (
  <Button
    kind="quiet"
    label={p.label}
    hint={p.hint}
    aria-keyshortcuts={p.hotkey}
    onPress={p.invoke}
  >
    {p.word ?? p.label} <Key chord={p.hotkey} />
  </Button>
);
