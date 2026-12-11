import {
  Slider as SdkSlider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from "@ui-sdk/react/slider";

type SliderValue = number | readonly number[];

/**
 * One slider for a single value or a range. A number draws one thumb; an array draws one thumb
 * per entry (two for a band). Drag a thumb or press the track; arrows step by `step`, Page keys
 * by ten steps, Home and End jump to the ends. `onValueChange` fires while it moves and
 * `onValueCommit` once on release, so a caller can show the live value and stage only the commit.
 * The value is the caller's: the slider holds no state of its own.
 */
export function Slider<Value extends SliderValue>(p: {
  /** The accessible name of the whole control. */
  label: string;
  value: Value;
  onValueChange: (value: Value) => void;
  onValueCommit?: (value: Value) => void;
  min?: number;
  max?: number;
  step?: number;
  /** Range only: the fewest steps two thumbs keep between them. */
  minStepsBetweenThumbs?: number;
  /** Range only: each thumb's name, in order. Defaults to "<label> minimum" and "<label> maximum". */
  thumbLabels?: readonly string[];
  disabled?: boolean;
  className?: string;
}) {
  const value: SliderValue = p.value;
  const values = typeof value === "number" ? [value] : [...value];
  const ends = [`${p.label} minimum`, `${p.label} maximum`];
  const thumbLabel = (index: number) =>
    values.length === 1 ? p.label : (p.thumbLabels?.[index] ?? ends[index] ?? p.label);
  return (
    <SdkSlider
      aria-label={p.label}
      className={p.className ? `pe-slider ${p.className}` : "pe-slider"}
      value={typeof value === "number" ? value : values}
      onValueChange={(value) => p.onValueChange(value as Value)}
      onValueCommit={(value) => p.onValueCommit?.(value as Value)}
      min={p.min}
      max={p.max}
      step={p.step}
      minStepsBetweenThumbs={p.minStepsBetweenThumbs}
      disabled={p.disabled}
    >
      <SliderControl className="pe-slider-control">
        <SliderTrack className="pe-slider-track">
          <SliderIndicator className="pe-slider-fill" />
          {values.map((_, index) => (
            <SliderThumb
              key={index}
              index={index}
              aria-label={thumbLabel(index)}
              className="pe-slider-thumb"
            />
          ))}
        </SliderTrack>
      </SliderControl>
    </SdkSlider>
  );
}
