import { observedElements, type NativeObservation } from "@pe/web-kernel/revit/observation";
import type { ElementTarget } from "@pe/web-kernel/revit/element-target";
import type { SceneInstance } from "@pe/web-kernel/scene/types";

export function sceneTarget(
  observation: NativeObservation,
  instance: SceneInstance,
): ElementTarget | null {
  if (!observation.scope) return null;
  if (instance.revitId === null)
    return {
      scope: observation.scope,
      ids: [],
      refs: [
        {
          elementId: null,
          uniqueId: instance.uniqueId,
          documentKey: instance.documentKey,
          linkInstanceIds: instance.linkInstanceId === null ? [] : [instance.linkInstanceId],
        },
      ],
    };
  const target = observedElements(observation, [instance.revitId]);
  return {
    ...target,
    refs: [...(target.refs ?? []), { elementId: instance.revitId, uniqueId: instance.uniqueId }],
  };
}
