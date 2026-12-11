import { routeAddresses as generated } from "./table.generated.ts";
export const routeAddresses = {
  ...generated,
  home: { ...generated.home, placePolicy: "none" as const },
  chat: { ...generated.chat, placePolicy: "none" as const },
  settings: { ...generated.settings, placePolicy: "singleton" as const },
  pods: { ...generated.pods, placePolicy: { subject: "member" } as const },
  page: { ...generated.page, placePolicy: { subject: "page" } as const },
};
export { SPACE_LAYERS, spaceElementKey } from "./space.ts";
export { FAMILIES_DEFAULT_QUERY } from "../families.ts";
export { SETTINGS_SECTIONS } from "../settings-sections.ts";
