import { emitRuntimeTrace } from "./trace-port.ts";

const projection = {};

function project<T>(source: object, state: T | null, expose: boolean): readonly T[] {
  const notices = expose && state !== null ? [state] : [];
  emitRuntimeTrace(source, (id) => {
    const mark = (value: T) => (typeof value === "object" && value !== null ? id(value) : 1);
    return {
      kind: "notices",
      recorded: source !== projection,
      retained: state === null ? null : mark(state),
      expose,
      count: notices.length,
      shown: expose && state !== null ? mark(state) : null,
    };
  });
  return notices;
}

/** Project a notice candidate from its owning state. A surface opts in explicitly. */
export const derivedNotices = <T>(state: T | null, expose = false): readonly T[] =>
  project(projection, state, expose);

/** One canonical set-aside record for one incident. The surface can read it or show it. */
export function createSetAside<T extends string>() {
  let record: Readonly<{ reason: T }> | null = null;
  const incident = {
    read: () => record,
    record(reason: T) {
      const attempt = Object.freeze({ reason });
      record ??= attempt;
      const retained = record;
      emitRuntimeTrace(incident, (id) => ({
        kind: "set-aside",
        attempt: id(attempt),
        retained: id(retained),
        wrote: attempt === retained,
      }));
      return retained;
    },
    notices(expose = false) {
      return project(incident, record, expose);
    },
  };
  return incident;
}
