import { useAddressPress } from "#/route/address-transport";
import { useState } from "react";
import { Pane, PaneSplit, paneRecipe } from "@pe/kit/lang/pane";
import { paneSplitRecipe, type PaneSide, type PaneSlots } from "@pe/kit/lang/pane-resize";
import { Palette, Plus } from "lucide-react";
import { Switch, switchRecipe } from "@pe/kit/lang/switch";
import { Tooltip, TooltipTrigger, TooltipContent } from "@pe/kit/lang/tooltip";
import { Surface } from "@pe/kit/lang/surface";
import { Button } from "@pe/kit/lang/button";
import { RecipeGrid, SpecimenFrame } from "./recipe-grid";

export function UiLayoutSpecimens() {
  const [collapsed, onCollapsedChange] = useState<PaneSide | null>("end");
  const [slotsFolded, setSlotsFolded] = useState<PaneSide | null>(null);
  const [made, setMade] = useState(0);
  const navigate = useAddressPress();
  const slots: PaneSlots = {
    head: [
      { label: "New note", icon: Plus, press: () => setMade((n) => n + 1) },
      // A link item is an anchor: open it in a new tab, or press it to move here in place.
      {
        label: "Swatch",
        icon: Palette,
        href: "/design-system/swatch",
        press: () => void navigate({ to: "/design-system/swatch" }),
      },
    ],
    foot: [{ label: "Clear", press: () => setMade(0) }],
  };
  return (
    <>
      <SpecimenFrame name="Surface" importPath="@pe/kit/lang/surface">
        <Surface head={<span>scroll-away head</span>}>
          <span>surface body</span>
        </Surface>
      </SpecimenFrame>
      <RecipeGrid
        name="Pane"
        importPath="@pe/kit/lang/pane"
        recipe={paneRecipe}
        render={(props) => (
          <div className="h-32 w-56">
            <Pane scroll={props.scroll as "auto" | "clip" | "visible"} title="pane">
              body
            </Pane>
          </div>
        )}
      />
      <SpecimenFrame name="Pane work and local outcomes" importPath="@pe/kit/lang/pane">
        <div className="h-32 w-80">
          <Pane title="capture">
            <Button
              kind="quiet"
              label="capture meshes"
              onPress={async () => {
                await new Promise((resolve) => setTimeout(resolve, 1200));
                return { kind: "receipt", label: "meshes captured" };
              }}
            >
              capture meshes
            </Button>
          </Pane>
        </div>
      </SpecimenFrame>
      <RecipeGrid
        name="PaneSplit"
        importPath="@pe/kit/lang/pane-resize"
        recipe={paneSplitRecipe}
        render={(props) => (
          <div className="h-24 w-64">
            <PaneSplit
              axis={(props.axis as "horizontal" | "vertical") ?? "horizontal"}
              grow={props.grow as boolean}
              start={<span>start</span>}
              end={<span>end</span>}
            />
          </div>
        )}
      />
      <SpecimenFrame name="Pane fold" importPath="@pe/kit/lang/pane-resize">
        <div className="h-32 w-80">
          <PaneSplit
            axis="horizontal"
            start={<Pane title="Subject">Drag the seam or press its chevrons</Pane>}
            end={<Pane title="Notes">Both panes can fold</Pane>}
            resize={{
              target: "end",
              defaultSize: 160,
              minSize: 80,
              collapse: {
                collapsed,
                onCollapsedChange,
                start: { title: "Subject" },
                end: { title: "Notes" },
              },
            }}
          />
        </div>
      </SpecimenFrame>
      <SpecimenFrame name="Pane slots" importPath="@pe/kit/lang/pane-resize">
        {/* Notes opens at the narrowest pane a route allows (240): its head items are icons. */}
        <div className="h-40 w-96">
          <PaneSplit
            axis="horizontal"
            start={
              <Pane title="Notes" slots={slots}>
                Fold me: the head and foot stay on the lip
              </Pane>
            }
            end={<Pane title="Note">{`${made} made`}</Pane>}
            resize={{
              target: "start",
              defaultSize: 240,
              minSize: 120,
              collapse: {
                collapsed: slotsFolded,
                onCollapsedChange: setSlotsFolded,
                start: { title: "Notes", slots },
              },
            }}
          />
        </div>
      </SpecimenFrame>
      <RecipeGrid
        name="Switch"
        importPath="@pe/kit/lang/switch"
        recipe={switchRecipe}
        render={(props) => <Switch size={props.size as "sm" | "default"} />}
      />
      <SpecimenFrame name="Tooltip" importPath="@pe/kit/lang/tooltip">
        <Tooltip>
          <TooltipTrigger>Hover or focus</TooltipTrigger>
          <TooltipContent>A shared hint.</TooltipContent>
        </Tooltip>
      </SpecimenFrame>
    </>
  );
}
