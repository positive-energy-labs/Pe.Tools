import { MessageCircle } from "lucide-react";
import { Key } from "@pe/ui/teach";
import { Button } from "@pe/ui/write";
import { startFeedback } from "../components/feedback-picker";
import { glyph } from "#/frame/desk/desk";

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
