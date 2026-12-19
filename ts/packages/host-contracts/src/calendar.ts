/**
 * The one local calendar: the Activity band and the Host's time drafts both read a day through
 * here, so a draft and the band it sits beside always mean the same instants.
 *
 * A window runs from local midnight of `day` to local midnight `days` later, in `zone`. Calendar
 * days, not 24-hour blocks: a day with a clock change is 23 or 25 hours. `startOfDay` handles zones
 * whose midnight does not exist on a transition day. A date the zone skipped entirely (Pacific/Apia
 * on 2011-12-30) is named in `skipped`, never quietly replaced by the following day.
 */
export interface CalendarWindow {
  readonly fromMs: number;
  readonly toMs: number;
  /** Dates in [day, day + days) that never occurred in `zone`. */
  readonly skipped: readonly string[];
}

export function calendarWindow(day: string, days: number, zone: string): CalendarWindow {
  const first = Temporal.PlainDate.from(day, { overflow: "reject" });
  const start = first.toZonedDateTime({ timeZone: zone });
  const end = first.add({ days }).toZonedDateTime({ timeZone: zone });
  const skipped = Array.from({ length: days }, (_, i) => first.add({ days: i })).filter(
    (date) => !date.equals(date.toZonedDateTime({ timeZone: zone }).toPlainDate()),
  );
  return {
    fromMs: start.epochMilliseconds,
    toMs: end.epochMilliseconds,
    skipped: skipped.map(String),
  };
}
