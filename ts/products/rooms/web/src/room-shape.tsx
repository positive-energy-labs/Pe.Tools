export function RoomShape({ rings }: { readonly rings: readonly (readonly [number, number][])[] }) {
  const points = rings.flat();
  const [xs, ys] = [points.map(([x]) => x), points.map(([, y]) => y)];
  const [left, top] = [Math.min(...xs), Math.max(...ys)];
  const [width, height] = [Math.max(...xs) - left, top - Math.min(...ys)];
  if (!(width > 0 && height > 0)) return <span className="text-ink-2">—</span>;
  const pad = Math.max(width, height) / 16;
  return (
    <svg
      aria-hidden
      data-room-shape
      viewBox={[-pad, -pad, width + 2 * pad, height + 2 * pad].join(" ")}
      width={32}
      height={20}
      className="block"
    >
      <path
        d={rings
          .map((ring) => `M${ring.map(([x, y]) => `${x - left},${top - y}`).join("L")}Z`)
          .join("")}
        fillRule="evenodd"
        fill="color-mix(in srgb, var(--viz-3) 15%, transparent)"
        stroke="var(--viz-3)"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}
