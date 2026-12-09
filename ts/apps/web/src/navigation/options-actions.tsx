import { MessageCircle } from "lucide-react";
import { Key } from "@pe/ui/teach";
import { Button } from "@pe/ui/write";
import "#/ui.css";
import { startFeedback } from "../components/feedback-picker";
import { glyph } from "#/frame/desk/desk";

/** Feedback from Settings; its chord is bound once, in `useWindowChrome`. */
export function SettingsActions() {
  return (
    <span>
      <Button
        kind="quiet"
        label="Feedback"
        icon={glyph(MessageCircle)}
        aria-keyshortcuts="Control+Shift+."
        onPress={startFeedback}
      >
        Feedback <Key chord="Mod+Shift+." />
      </Button>
    </span>
  );
}
