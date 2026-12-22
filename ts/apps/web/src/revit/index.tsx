import { compare, render } from "@pe/ui/revit";
import type { Note, Spec } from "@pe/ui/revit";

export { set } from "@pe/ui/revit";
export type { Dialog, Note, Palette, Piece, Ribbon, Spec, Task } from "@pe/ui/revit";

export function Revit(props: { spec: Spec; notes?: Note[] }) {
  return (
    <div
      className="contents"
      dangerouslySetInnerHTML={{ __html: render(props.spec, { notes: props.notes }) }}
    />
  );
}

export function RevitCompare(props: {
  a: Spec;
  b: Spec;
  notes?: Note[];
  labels?: [string, string];
}) {
  return (
    <div
      className="contents"
      dangerouslySetInnerHTML={{
        __html: compare(props.a, props.b, { notes: props.notes, labels: props.labels }),
      }}
    />
  );
}
