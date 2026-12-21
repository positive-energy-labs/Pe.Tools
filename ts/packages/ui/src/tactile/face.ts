import { createElement, type ReactNode } from "react";

type ClassName = string | ((state: never) => string | undefined) | undefined;

const join = (face: string, own: ClassName): ClassName =>
  typeof own === "function"
    ? (((state: never) => `${face} ${own(state) ?? ""}`.trimEnd()) as ClassName)
    : own
      ? `${face} ${own}`
      : face;

export function faced<Part extends (props: never) => ReactNode>(
  part: Part,
  face: string,
  layer?: "layer",
): Part {
  const mark = layer ? { "data-tactile-layer": "" } : {};
  const Faced = (props: { className?: ClassName }) =>
    createElement(part as never, { ...mark, ...props, className: join(face, props.className) });
  Faced.displayName = `Tactile(${part.name})`;
  return Faced as unknown as Part;
}
