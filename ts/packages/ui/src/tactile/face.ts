import { createElement, type ReactNode } from "react";

/** A part's `className`: text, or a function of the part's state (the SDK accepts both). */
type ClassName = string | ((state: never) => string | undefined) | undefined;

const join = (face: string, own: ClassName): ClassName =>
  typeof own === "function"
    ? (((state: never) => `${face} ${own(state) ?? ""}`.trimEnd()) as ClassName)
    : own
      ? `${face} ${own}`
      : face;

/**
 * An SDK part wearing a tactile face: the same component and props, with the face's class from
 * `tactile.css` put ahead of the caller's `className`. The part keeps its own `data-slot`, state
 * attributes and refs, so the face is paint only.
 */
export function faced<Part extends (props: never) => ReactNode>(part: Part, face: string): Part {
  const Faced = (props: { className?: ClassName }) =>
    createElement(part as never, { ...props, className: join(face, props.className) });
  Faced.displayName = `Tactile(${part.name})`;
  return Faced as unknown as Part;
}
