import type { CSSProperties } from "react";
import "@pe/kit/lang/lang.css";
import { Button } from "@pe/kit/lang/button";
import { PaneRailTitle } from "@pe/kit/lang/pane";
import type { TeachRect } from "@pe/kit/lang/teach";

/** A page's measured or declared regions; selection operates this map, never the source page. */
export function PageMap({
  picture,
  value,
  onValueChange,
}: {
  picture: {
    width: number;
    height: number;
    regions: readonly (TeachRect & {
      key: string;
      label: string;
      ordinal?: string;
      orientation?: "horizontal" | "vertical";
    })[];
  };
  value: string;
  onValueChange: (key: string) => void;
}) {
  return (
    <div
      className="relative min-w-0 w-[min(100%,36rem,calc(22rem*var(--map-aspect,1)))] [--rail-h:var(--item-h)] [&_[data-slot=pane-title]]:text-[length:var(--type-small-size)] [&_[data-slot=pane-title]]:leading-(--type-small-line-height) [&_[data-slot=pane-rail-title]]:text-[length:var(--type-small-size)] [&_[data-slot=pane-rail-title]]:leading-(--type-small-line-height) [&>[data-slot=button-host]>[data-map-region]]:absolute [&>[data-slot=button-host]>[data-map-region]]:min-h-0 [&>[data-slot=button-host]>[data-map-region]]:items-start [&>[data-slot=button-host]>[data-map-region]]:justify-start [&>[data-slot=button-host]>[data-map-region]]:overflow-hidden [&>[data-slot=button-host]>[data-map-region]]:rounded-none [&>[data-slot=button-host]>[data-map-region]]:p-0 [&>[data-slot=button-host]>[data-map-region]]:text-left [&>[data-slot=button-host]>[data-map-region]]:whitespace-normal [&>[data-slot=button-host]>[data-map-rail]]:items-center [&>[data-slot=button-host]>[data-map-rail]]:justify-center [&>[data-slot=button-host]>[data-map-rail=vertical]>span[data-slot=pane-rail-title]]:hidden [&>[data-slot=button-host]>[data-map-region]>span]:block [&>[data-slot=button-host]>[data-map-region]>span]:truncate"
      role="group"
      aria-label="Page regions"
      data-page-map=""
      style={
        {
          aspectRatio: `${picture.width} / ${picture.height}`,
          "--map-aspect": picture.width / picture.height,
        } as CSSProperties
      }
    >
      {picture.regions.map((region, index) => (
        <Button
          key={region.key}
          label={`Show ${region.label} controls`}
          pressed={value === region.key}
          data-map-region={region.key}
          data-map-rail={region.orientation}
          onClick={() => onValueChange(region.key)}
          style={{
            left: `${(region.left / picture.width) * 100}%`,
            top: `${(region.top / picture.height) * 100}%`,
            width: `${(region.width / picture.width) * 100}%`,
            height: `${(region.height / picture.height) * 100}%`,
          }}
        >
          {region.orientation ? (
            <PaneRailTitle title={region.label} orientation={region.orientation} />
          ) : (
            <div className="flex min-w-0 items-baseline gap-2">
              <h2 data-slot="pane-title">
                {region.ordinal ?? index + 1} {region.label}
              </h2>
            </div>
          )}
        </Button>
      ))}
    </div>
  );
}
