import { Slider } from "@pe/ui/tactile";
import { Chip } from "@pe/ui/write";
import { useState, type ReactNode } from "react";
import { CameraBar, pose, type Camera } from "./stage";
import { missing } from "./garage";
export function Range({
  name,
  value,
  min,
  max,
  step = 1,
  unit = "ft",
  change,
  disabled = false,
}: {
  name: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  unit?: string;
  change: (n: number) => void;
  disabled?: boolean;
}) {
  return (
    <div className="as-range">
      <span>{name}</span>
      <Slider<number>
        disabled={disabled}
        label={name}
        value={value}
        min={min}
        max={max}
        step={step}
        onValueChange={change}
      />
      <span className="font-mono">
        {+value.toFixed(2)} {unit}
      </span>
    </div>
  );
}
export function useCamera(initial: Camera = pose()) {
  const [camera, change] = useState(initial);
  return { stage: { camera, change }, bar: <CameraBar camera={camera} change={change} /> };
}
export function Title({
  name,
  icon,
  children,
}: {
  name: string;
  icon: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header className="as-bar" data-ground="page">
      {icon}
      <h1>{name}</h1>
      <span className="as-room">Chadds · East Garage Mechanical Room</span>
      <span className="as-grow" />
      {children}
      <Chip dashed>Fixture · R25</Chip>
    </header>
  );
}
export function Coverage() {
  return (
    <span data-tone="caution">
      <span className="font-mono">UNKNOWN</span> · {missing}
    </span>
  );
}
export function Section({ name, children }: { name: string; children?: ReactNode }) {
  return (
    <div className="as-row">
      <h2 className="caps">{name}</h2>
      <span className="as-grow" />
      {children}
    </div>
  );
}
