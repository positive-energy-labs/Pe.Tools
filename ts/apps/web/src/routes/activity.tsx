/**
 * /activity?day=YYYY-MM-DD&days=N&zone=<IANA>: what this machine recorded over local calendar days,
 * drawn as one band. A value that is not one is dropped, never guessed: an unknown zone falls back
 * to the browser's own. The selected observation is route state, never part of the address: mark
 * ids carry recorder keys and raw instants, and an address travels in Referer headers and copied
 * links. The time entry draft for a single shown day sits under the band (`#/activity/draft`).
 */
import { createFileRoute, useRouter, useRouterState } from "@tanstack/react-router";
import { useLayoutEffect, useMemo, useState } from "react";
import { z } from "zod";
import { routeDeclarations } from "@pe/host-contracts/agent/route-manifest";
import { Pane } from "@pe/ui/pane";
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
import { Button, Empty, Input, OutcomeDetails, Switcher } from "@pe/ui/write";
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
import {
  addressHref,
  browserAddress,
  commitAddress,
  correctAddress,
  historyOf,
  rawQuery,
  useAddressVisit,
} from "#/route/url";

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

/** The selection never lives in the address. An address arriving with a selection parameter (a
 *  pasted or bookmarked link) is replaced without it, keeping every other key, before anything
 *  reads activity: no request made by this route carries it in its Referer, and no later address
 *  or copied link inherits it. */
const PRIVATE_KEY = "mark";

function ActivityRoute() {
  const router = useRouter();
  useRouterState({ select: (state) => state.location.searchStr });
  const [, settled] = useState(0);
  // The gate reads the document's own URL, not the router's: the router's history updates its
  // location at once but writes the browser URL a microtask later, and a read made in between would
  // still send the old URL as its Referer.
  const stray = browserAddress().searchParams.has(PRIVATE_KEY);
  useLayoutEffect(() => {
    if (!stray) return;
    correctAddress(historyOf(router), (at) => {
      const query = new URLSearchParams(at.search);
      query.delete(PRIVATE_KEY);
      return addressHref(at.pathname, query, at.hash);
    });
    // Queued after the history's own write, so this render sees the clean URL.
    queueMicrotask(() => settled((n) => n + 1));
  }, [stray]);
  return stray ? null : <ActivityBand />;
}

function ActivityBand() {
  const search = Route.useSearch();
  const router = useRouter();
  const visit = useAddressVisit();
  const zone = search.zone ?? browserZone();
  const day = search.day ?? todayIn(zone);
  const days = search.days ?? 1;
  const window = useMemo(() => windowOf(day, days, zone), [day, days, zone]);
  const [generation, setGeneration] = useState(0);
  const { reading, held } = useActivity(window, generation);
  // A selection belongs to the window it was made in; another day or zone starts with none.
  const windowKey = `${window.fromMs}/${window.toMs}/${window.zone}`;
  const [chosen, setChosen] = useState<{ window: string; mark: string } | null>(null);
  const selected = chosen?.window === windowKey ? chosen.mark : null;
  const select = (mark: string | null) => setChosen(mark ? { window: windowKey, mark } : null);

  const address = (change: Record<string, string | null>) => {
    const query = rawQuery(router);
    query.delete(PRIVATE_KEY);
    for (const [name, value] of Object.entries(change))
      if (value === null) query.delete(name);
      else query.set(name, value);
    void commitAddress(visit(), router, "/activity", query);
  };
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
      <Pane id="band" title={words.band.title} help={words.band.purpose} busy={busy}>
        <div className="grid gap-3">
          <div className="flex flex-wrap items-end gap-2" data-activity="controls">
            <Button
              kind="quiet"
              label="Previous day"
              nav="back"
              onPress={() => address({ day: shiftDay(day, -1) })}
            />
            <span data-activity="date">
              <Input
                type="date"
                aria-label="First day"
                value={day}
                onChange={(e) =>
                  validDay(e.currentTarget.value) && address({ day: e.currentTarget.value })
                }
              />
            </span>
            <Button
              kind="quiet"
              label="Next day"
              nav="forward"
              onPress={() => address({ day: shiftDay(day, 1) })}
            />
            <Button
              kind="quiet"
              label="Today"
              refusal={day === todayIn(zone) ? "Already showing today" : null}
              onPress={() => address({ day: todayIn(zone) })}
            />
            <Switcher
              label="Days shown"
              value={String(days) as (typeof DAY_CHOICES)[number]["value"]}
              options={DAY_CHOICES}
              onChange={(v) => address({ days: v === "1" ? null : v })}
            />
            <ZonePicker zone={zone} onPick={(z) => address({ zone: z })} />
            <Button
              kind="framed"
              label="Refresh"
              hint="Read what was recorded again"
              busy={busy}
              onPress={() => setGeneration((g) => g + 1)}
            />
          </div>
          {window.day !== day && (
            <p role="note" data-skipped-day={day} data-tone="caution">
              {day} did not happen in {zone}: the clock skipped that whole day. Showing from{" "}
              {window.day}.
            </p>
          )}
          {answer ? (
            <>
              <Coverage answer={answer} window={window} />
              {answer.rows.length ? (
                <Band
                  key={`${window.fromMs}-${window.toMs}-${window.zone}`}
                  window={window}
                  answer={answer}
                  selected={selected}
                  select={select}
                />
              ) : (
                <EmptyWindow />
              )}
            </>
          ) : reading.state === "refused" ? (
            // The reason sits in the route band; the pane says only that nothing is shown.
            <Empty story="scope" exit="Refresh to try again.">
              Nothing is shown because activity could not be read.
            </Empty>
          ) : (
            <p className="text-ink-2" aria-busy="true">
              Reading recorded activity…
            </p>
          )}
          <ActivityDraft window={window} reading={reading} selected={selected} select={select} />
        </div>
      </Pane>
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
