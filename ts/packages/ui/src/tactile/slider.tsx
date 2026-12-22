import {
  Slider as SdkSlider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from "@ui-sdk/react/slider";

type SliderValue = number | readonly number[];

export function Slider<Value extends SliderValue>(p: {
  label: string;
  value: Value;
  onValueChange: (value: Value) => void;
  onValueCommit?: (value: Value) => void;
  min?: number;
  max?: number;
  step?: number;
  minStepsBetweenThumbs?: number;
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
