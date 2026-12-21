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
