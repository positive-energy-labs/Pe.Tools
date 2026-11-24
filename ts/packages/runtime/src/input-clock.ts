/**
 * One input's clock, stamped by its owner at the single point it publishes typed state. `revision`
 * moves only when the actionable projection changes; `sample` moves on every publication, so a
 * read refused for a racing input gets one more chance on the next sample.
 */
export interface ClockStamp {
  readonly revision: number;
  readonly sample: number;
}

export function inputClock<A>(project: (value: A) => string) {
  let revision = 0,
    sample = 0,
    last: string | undefined;
  return (value: A): ClockStamp => {
    const key = project(value);
    if (key !== last) {
      last = key;
      revision++;
    }
    return { revision, sample: ++sample };
  };
}
