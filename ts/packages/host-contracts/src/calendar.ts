/**
 * The one local calendar: the Activity band and the Host's time drafts both read a day through
 * here, so a draft and the band it sits beside always mean the same instants.
 *
 * A window runs from local midnight of `day` to local midnight `days` later, in `zone`. Calendar
 * days, not 24-hour blocks: a day with a clock change is 23 or 25 hours. `startOfDay` handles zones
 * whose midnight does not exist on a transition day. A whole day the zone skipped (Pacific/Apia,
 * 2011-12-30) starts on the next day that exists, and the window's `day` names that day, so a
 * caller can tell the person (the band) or refuse (a time draft) instead of showing the next day
 * under the date they asked for.
 */
export interface CalendarWindow {
  readonly fromMs: number;
  readonly toMs: number;
  /** The local date the window actually starts on; differs from the asked day only if skipped. */
  readonly day: string;
}

export function calendarWindow(day: string, days: number, zone: string): CalendarWindow {
  const start = Temporal.PlainDate.from(day, { overflow: "reject" }).toZonedDateTime({
    timeZone: zone,
  });
  const end = start.add({ days }).startOfDay();
  return {
    fromMs: start.epochMilliseconds,
    toMs: end.epochMilliseconds,
    day: start.toPlainDate().toString(),
  };
}
