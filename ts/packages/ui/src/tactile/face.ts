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
 * `tactile.css` put ahead of the caller's `className`. The part keeps its own state attributes and
 * refs, so the face is paint only. `data-slot` is the SDK's own part name (its `layer.css` keys on
 * it), so neither a face nor app code ever writes one; the repo guard holds app code to that.
 * A `layer` part is a top-layer panel: it is stamped `data-tactile-layer`, the mark by which the
 * one overlay stack (`overlay/layers.ts`) counts it beside the platform's popovers and modals.
 */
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
