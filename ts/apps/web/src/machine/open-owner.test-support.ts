import type { OpenOwner } from "./context";

/** The open-controls owner the browser root supplies (`OpenControlsFactory`), inert: a frame
 *  mounted without the app root still draws the desk's Revit controls, and refuses to run them. */
export const inertOpenOwner: OpenOwner = {
  subscribe: () => () => {},
  version: () => 0,
  busy: () => null,
  fixture: null,
  view: {
    read: () => {
      throw Error("No open command was used");
    },
    setPage: () => {},
  },
  readings: {
    get: () => {
      throw Error("No open reading was used");
    },
    mount: () => () => {},
  },
  control: () => {
    throw Error("No open command was used");
  },
};
