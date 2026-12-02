import { historyOf } from "#/route/address-transport";
import type { useRouter } from "@tanstack/react-router";

export { rawQuery } from "./address-transport";

type AnyRouter = ReturnType<typeof useRouter>;
const parsed = new WeakMap<object, ReturnType<AnyRouter["parseLocation"]>>();

/**
 * The router's current location, parsed once per navigation. History swaps its `location` object
 * on every change, so the object is the cache key; every route-activity check reads through here
 * instead of re-parsing (and re-decoding every search key) per subscriber.
 */
export function currentLocation(router: AnyRouter) {
  const at = historyOf(router).location;
  let hit = parsed.get(at);
  if (!hit) parsed.set(at, (hit = router.parseLocation(at)));
  return hit;
}
