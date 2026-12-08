import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";

import { ThemeToggle } from "@pe/kit";
import { FactChip } from "@pe/kit/lang/chip";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { CommandPanel, ListViewPanel, Panel } from "#/design-system/list-specimen";
import { Link } from "#/route/address-link";

export const Route = createFileRoute("/design-system_/list")({
  validateSearch: (search: Record<string, unknown>): { list?: string } => ({
    list: typeof search.list === "string" ? search.list : undefined,
  }),
  component: ListRoute,
});

function ListRoute() {
  const [said, setSaid] = useState<string | null>(null);
  return (
    <div className="min-h-screen">
      <header className="sticky z-sticky">
        <div className="flex items-center justify-between py-2.5">
          <div className="flex min-w-0 items-baseline gap-3">
            <Link
              className="t-small face-mono text-ink-2"
              to="/$route"
              params={{ route: "design-system" }}
            >
              ← design system
            </Link>
            <span className="t-title text-ink">list &amp; command</span>
            <FactChip dashed title="Every specimen uses fixture data.">
              fixture
            </FactChip>
          </div>
          <ThemeToggle />
        </div>
      </header>
      <main className="flex flex-col gap-6 pt-4 pb-16">
        <div className="grid gap-6 md:grid-cols-2">
          <Panel title="virtualized list" kind="ListView · useList">
            <ListViewPanel say={setSaid} />
          </Panel>
          <Panel title="command picker" kind="Command">
            <CommandPanel say={setSaid} />
          </Panel>
        </div>
        {said ? (
          <OutcomeLine kind="advisory" label={said} says="the specimen writes nothing" />
        ) : null}
      </main>
    </div>
  );
}
