/**
 * /activity?day=YYYY-MM-DD&days=N&zone=<IANA>&mark=<mark id>: what this machine observed over local
 * calendar days, drawn as one band (left) beside the time entry draft (right, T2's pane). A value
 * that is not one is dropped, never guessed: an unknown zone falls back to the browser's own.
 */
import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { z } from "zod";
import { routeDeclarations } from "@pe/host-contracts/agent/route-manifest";
import { Pane, Split } from "@pe/ui/pane";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxField,
  ComboboxGroup,
  ComboboxGroupLabel,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
} from "@pe/ui/tactile";
import { Button, Input, OutcomeDetails, Switcher } from "@pe/ui/write";
import { Band, Coverage, EmptyWindow } from "#/activity/band";
import { ActivityDraft } from "#/activity/draft";
import {
  browserZone,
  MAX_DAYS,
  shiftDay,
  todayIn,
  validDay,
  validZone,
  windowOf,
} from "#/activity/model";
import { useActivity, type ActivityReading } from "#/work/use-activity";
import { RouteBand } from "#/navigation/route-controls";
import { commitAddress, rawQuery, useAddressVisit } from "#/route/url";

const words = routeDeclarations.activity.manifest.panes;

export const activitySearch = (search: Record<string, unknown>) => {
  const text = z.string().min(1);
  const zone = text.safeParse(search.zone).data;
  const day = text.safeParse(search.day).data;
  const days = z.coerce.number().int().min(1).max(MAX_DAYS).safeParse(search.days).data;
  return {
    zone: zone && validZone(zone) ? zone : undefined,
    day: day && validDay(day) ? day : undefined,
    days,
    mark: text.safeParse(search.mark).data,
  };
};

export const Route = createFileRoute("/activity")({
  validateSearch: activitySearch,
  component: ActivityRoute,
});

const DAY_CHOICES = [
  { value: "1", label: "1 day" },
  { value: "2", label: "2 days" },
  { value: "3", label: "3 days" },
  { value: "7", label: "7 days" },
] as const;

function ActivityRoute() {
  const search = Route.useSearch();
  const router = useRouter();
  const visit = useAddressVisit();
  const zone = search.zone ?? browserZone();
  const day = search.day ?? todayIn(zone);
  const days = search.days ?? 1;
  const window = useMemo(() => windowOf(day, days, zone), [day, days, zone]);
  const [generation, setGeneration] = useState(0);
  const { reading, held } = useActivity(window, generation);
  const selected = search.mark ?? null;

  const address = (change: Record<string, string | null>, replace = false) => {
    const query = rawQuery(router);
    for (const [name, value] of Object.entries(change))
      if (value === null) query.delete(name);
      else query.set(name, value);
    void commitAddress(visit(), router, "/activity", query, { replace });
  };
  const select = (mark: string | null) => address({ mark }, true);
  const busy = reading.state === "reading";
  const answer = reading.state === "ready" ? reading.answer : held;

  return (
    <section
      data-findings-route="activity"
      data-url-settled=""
      data-activity-route={reading.state}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <RouteBand>
        <Readiness reading={reading} />
      </RouteBand>
      <Split
        id="activity-root"
        axis="row"
        sized={{ side: "end", px: 340 }}
        endSide={{ floor: 260, fold: words.draft.title }}
        start={
          <Pane id="band" title={words.band.title} help={words.band.purpose} busy={busy}>
            <div className="grid gap-3">
              <div className="flex flex-wrap items-end gap-2" data-activity="controls">
                <Button
                  kind="quiet"
                  label="Previous day"
                  nav="back"
                  onPress={() => address({ day: shiftDay(day, -1), mark: null })}
                />
                <span data-activity="date">
                  <Input
                    type="date"
                    aria-label="First day"
                    value={day}
                    onChange={(e) =>
                      validDay(e.currentTarget.value) &&
                      address({ day: e.currentTarget.value, mark: null })
                    }
                  />
                </span>
                <Button
                  kind="quiet"
                  label="Next day"
                  nav="forward"
                  onPress={() => address({ day: shiftDay(day, 1), mark: null })}
                />
                <Button
                  kind="quiet"
                  label="Today"
                  refusal={day === todayIn(zone) ? "Already showing today" : null}
                  onPress={() => address({ day: todayIn(zone), mark: null })}
                />
                <Switcher
                  label="Days shown"
                  value={String(days) as (typeof DAY_CHOICES)[number]["value"]}
                  options={DAY_CHOICES}
                  onChange={(v) => address({ days: v === "1" ? null : v, mark: null })}
                />
                <ZonePicker zone={zone} onPick={(z) => address({ zone: z })} />
                <Button
                  kind="framed"
                  label="Refresh"
                  hint="Read the recorder again from the first page"
                  busy={busy}
                  onPress={() => setGeneration((g) => g + 1)}
                />
              </div>
              {answer ? (
                <>
                  <Coverage answer={answer} window={window} />
                  {answer.rows.length ? (
                    <Band
                      key={`${window.fromMs}-${window.toMs}`}
                      window={window}
                      answer={answer}
                      selected={selected}
                      select={select}
                    />
                  ) : (
                    <EmptyWindow />
                  )}
                </>
              ) : reading.state === "refused" ? null : (
                <p className="text-ink-2" aria-busy="true">
                  Reading recorded activity…
                </p>
              )}
            </div>
          </Pane>
        }
        end={
          <Pane id="draft" title={words.draft.title} help={words.draft.purpose}>
            <ActivityDraft window={window} reading={reading} selected={selected} select={select} />
          </Pane>
        }
      />
    </section>
  );
}

function Readiness({ reading }: { reading: ActivityReading }) {
  if (reading.state === "ready") return null;
  if (reading.state === "reading")
    return (
      <span role="status" data-readiness="pending">
        Reading activity{reading.pages ? `, page ${reading.pages}` : ""}…
      </span>
    );
  const local = reading.status === 403;
  return (
    <span
      role="alert"
      data-readiness="blocked"
      data-refusal={reading.problem ?? reading.status}
      className="min-w-0 wrap-anywhere"
    >
      {local
        ? "Activity opens only on this computer's desktop or terminal."
        : reading.status === 503
          ? "Activity storage is unavailable, so nothing can be shown. This is not an empty day."
          : "Activity could not be read."}{" "}
      <OutcomeDetails detail={reading.message} />
    </span>
  );
}

const ZONES = (() => {
  const all = Intl.supportedValuesOf("timeZone");
  const groups = new Map<string, string[]>();
  for (const zone of ["UTC", ...all.filter((z) => z !== "UTC")]) {
    const region = zone.includes("/") ? zone.split("/")[0]! : "Other";
    groups.set(region, [...(groups.get(region) ?? []), zone]);
  }
  return [...groups.entries()];
})();

function ZonePicker({ zone, onPick }: { zone: string; onPick: (zone: string) => void }) {
  return (
    <span data-activity="zone" data-zone={zone}>
      <Combobox
        value={zone}
        onValueChange={(next: string | null) => next && validZone(next) && onPick(next)}
        autoHighlight
      >
        <ComboboxField>
          <ComboboxInput aria-label="Time zone" placeholder={zone} />
          <ComboboxTrigger aria-label="Show time zones">▾</ComboboxTrigger>
        </ComboboxField>
        <ComboboxContent sideOffset={6} align="start">
          <ComboboxEmpty>No zone matches; clear the search.</ComboboxEmpty>
          <ComboboxList>
            {ZONES.map(([region, zones]) => (
              <ComboboxGroup key={region}>
                <ComboboxGroupLabel>{region}</ComboboxGroupLabel>
                {zones.map((z) => (
                  <ComboboxItem key={z} value={z} label={z}>
                    {z}
                  </ComboboxItem>
                ))}
              </ComboboxGroup>
            ))}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>
    </span>
  );
}
