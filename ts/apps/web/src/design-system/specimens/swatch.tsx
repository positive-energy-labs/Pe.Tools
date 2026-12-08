import { Link } from "#/route/address-link";

import { ThemeToggle } from "@pe/kit";
import { FactChip } from "@pe/kit/lang/chip";
import { SearchControl } from "@pe/kit/lang/search-control";
import { KeyHint } from "@pe/kit/lang/key-hint";

import { LangBaySpecimens } from "./lang-bay";
import { LangCellSpecimens } from "./lang-cells";
import { LangMachineSpecimens } from "./lang-machine";
import { LangStatusSpecimens } from "./lang-status";
import { LangPressSpecimens } from "./lang-verbs";
import { LangCommandSpecimens } from "./lang-command";
import { LangListSpecimens } from "./lang-list";
import { LangWorkflowSpecimens } from "./lang-workflow";
import { UiInputSpecimens } from "./ui-inputs";
import { UiLayoutSpecimens } from "./ui-layout";
import { UiSurfaceSpecimens } from "./ui-surfaces";
import { LangChatSpecimens } from "./lang-chat";

export function SwatchSpecimens() {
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
            <span className="t-title text-ink">swatch</span>
            <span className="t-small face-mono text-ink-mute">
              every component · every variant · every state · the import path
            </span>
            <FactChip dashed title="Every specimen uses fixture data.">
              fixture
            </FactChip>
          </div>
          <ThemeToggle />
        </div>
      </header>
      <main className="flex flex-col gap-8 pt-6 pb-24">
        <div className="flex flex-col gap-2">
          <p className="t-head text-ink">The swatch.</p>
          <p className="t-prose text-ink-2">
            A lookup table, not a spec. Each recipe grid reads the shipping variant vocabulary, and
            each frame names the import path and its current static-import census.
          </p>
          <p className="t-small t-upper text-ink-2">lang · the design language primitives</p>
        </div>
        <LangWorkflowSpecimens />
        <section className="flex flex-col gap-2" aria-label="Search and shortcut primitives">
          <SearchControl className="max-w-sm">
            <input
              aria-label="Search control specimen"
              placeholder="Search this table"
              className="min-w-0 flex-1 bg-transparent outline-none"
            />
            <KeyHint hotkey="/" />
          </SearchControl>
        </section>
        <section className="flex flex-col gap-2" aria-label="Table typography roles">
          <span className="role-titlebar">Duct segments</span>
          <span className="role-colhead">Airflow (cfm)</span>
          <Link
            className="t-small text-ink-2"
            to="/design-system/table-controls"
            search={{ dataset: "segments" }}
          >
            See column heads on the table-controls specimen
          </Link>
        </section>
        <LangListSpecimens />
        <LangCommandSpecimens />
        <LangChatSpecimens />
        <LangCellSpecimens />
        <LangStatusSpecimens />
        <LangMachineSpecimens />
        <LangBaySpecimens />
        <LangPressSpecimens />
        <p className="t-small t-upper text-ink-2">ui · the surviving application component layer</p>
        <UiInputSpecimens />
        <UiSurfaceSpecimens />
        <UiLayoutSpecimens />
      </main>
    </div>
  );
}
