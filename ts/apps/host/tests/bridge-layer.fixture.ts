import { Effect } from "effect";
import { makeRevitBridge } from "../src/bridge.ts";

/** Protocol fixtures provide their own custody. The isolated-home test uses the production census. */
export const RevitBridgeFixture = makeRevitBridge(() => Effect.succeed(true));
