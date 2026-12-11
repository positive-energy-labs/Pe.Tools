import { createFileRoute } from "@tanstack/react-router";
import type { z } from "zod";
import { handle } from "@pe/host-contracts/agent/handle";
import { product, takeoffsWork } from "@pe/rooms-contract/product";
import { TakeoffsScreen } from "@pe/takeoffs-web/screen";
import { Pane } from "@pe/ui/pane";
import { ReviewedCommandButton } from "#/work/command-button";
import { useDisplayedRead, useRead } from "#/work/use-read";
import { WorkRoute, type WorkSurface, type WorkView } from "#/work/work-route";

const { core: adoption, reads } = product.routes.takeoffs;

export const Route = createFileRoute("/takeoffs")({ component: TakeoffsRoute });

function TakeoffsRoute() {
  return (
    <WorkRoute
      route="takeoffs"
      work={{ schema: takeoffsWork.schema, restoreLabel: "Restore recorded View adoption Work" }}
      screen={useTakeoffsScreen}
    />
  );
}

function useTakeoffsScreen(s: WorkSurface<"takeoffs", typeof takeoffsWork.schema>): WorkView {
  const { page, patch, target, fixture } = s.place;
  const { views, capture } = page;
  const options = { target, fixture };
  const enabled = target || fixture;
  const core = useRead<z.output<typeof adoption.output>["value"]>(
    adoption,
    enabled ? { views } : null,
    options,
  );
  const plans = useRead<z.output<typeof reads.plans.output>["value"]>(
    reads.plans,
    enabled ? {} : null,
    options,
  );
  const captures = useRead<z.output<typeof reads.captures.output>["value"]>(
    reads.captures,
    enabled ? { capture } : null,
    options,
  );

  return {
    ...useDisplayedRead(core),
    status: s.statusOf(core, "Loading View adoption…"),
    panes: (
      <Pane
        id="takeoffs"
        title="View adoption"
        help="Choose plans and stage designer region names and system tags"
        scroll="auto"
        busy={core.status === "loading"}
      >
        <TakeoffsScreen
          views={views}
          capture={capture}
          onPlans={(views) => void patch({ views })}
          onCapture={(capture) => void patch({ capture })}
          onChoice={(key, choice) =>
            void s.cellAt(["adopt", key]).stage(choice, { label: "Edit adoption choice" })
          }
          core={core}
          plans={plans}
          captures={captures}
          work={s.work}
          readOnly={s.readOnly}
          say={s.say}
          adopt={(command) => (
            <ReviewedCommandButton
              name="--pe.takeoffs.adopt"
              command={handle("takeoffs.adopt")}
              label="adopt"
              target={target}
              work={s.work}
              {...command}
            />
          )}
        />
      </Pane>
    ),
  };
}
