import { CHAT_SEEDS } from "./chat-examples.fixture.ts";

/** The same context the fixture workbench uses, published through the ordinary Value decoder. */
export const contextFixtures = Object.fromEntries(
  Object.entries(CHAT_SEEDS).map(([name, seed]) => [
    name,
    () => ({
      data: { capabilities: seed.readings.capabilities },
      coverage: { requested: [], covered: [], refused: [], unknown: [] },
    }),
  ]),
);
