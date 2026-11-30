import { useSyncExternalStore } from "react";
import type { createComposer, DraftKey } from "./composer-controller";

export function useComposer(controller: ReturnType<typeof createComposer>, key: DraftKey) {
  useSyncExternalStore(controller.subscribe, controller.version, controller.version);
  return {
    view: controller.view(key),
    dispatch: (intent: Parameters<typeof controller.dispatch>[0]["intent"]) =>
      void controller.dispatch({ key, intent }),
  };
}
