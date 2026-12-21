import type { Point2, AffineFrame } from "@pe/web-kernel/lib/affine-frame";
type PlanRegistration = {
  imageSha256?: string;
  width: number;
  height: number;
  topLeft: readonly [number, number];
  topRight: readonly [number, number];
  bottomLeft: readonly [number, number];
};

function planCanvasTransform(
  plan: PlanRegistration,
  vp: { minX: number; maxY: number; pxPerFt: number },
): [number, number, number, number, number, number] {
  return [
    ((plan.topRight[0] - plan.topLeft[0]) * vp.pxPerFt) / plan.width,
    (-(plan.topRight[1] - plan.topLeft[1]) * vp.pxPerFt) / plan.width,
    ((plan.bottomLeft[0] - plan.topLeft[0]) * vp.pxPerFt) / plan.height,
    (-(plan.bottomLeft[1] - plan.topLeft[1]) * vp.pxPerFt) / plan.height,
    (plan.topLeft[0] - vp.minX) * vp.pxPerFt,
    (vp.maxY - plan.topLeft[1]) * vp.pxPerFt,
  ];
}

export interface PlanImage {
  href: string;
  registration: PlanRegistration;
}

export const planCorners = (plan: PlanImage): Point2[] => {
  const { topLeft: a, topRight: b, bottomLeft: c } = plan.registration;
  return [a, b, c, [b[0] + c[0] - a[0], b[1] + c[1] - a[1]]];
};

function planViewport(frame: Pick<AffineFrame, "scale" | "toViewport">) {
  const [tx, ty] = frame.toViewport([0, 0]);
  return { minX: -tx / frame.scale, maxY: ty / frame.scale, pxPerFt: frame.scale };
}

export function PlanImageLayer({
  plan,
  frame,
}: {
  plan: PlanImage;
  frame: Pick<AffineFrame, "scale" | "toViewport">;
}) {
  const { registration } = plan;
  return (
    <image
      data-layer="plan-image"
      href={plan.href}
      width={registration.width}
      height={registration.height}
      transform={`matrix(${planCanvasTransform(registration, planViewport(frame)).join(",")})`}
      preserveAspectRatio="none"
      pointerEvents="none"
    />
  );
}
