/** Exact source line counts of each variant folder, read at build time so the HUD never lies. */
const count = (files: Record<string, string>) => {
  const lines = Object.values(files).reduce(
    (n, text) => n + text.split("\n").filter((line) => line.trim() !== "").length,
    0,
  );
  return { lines, files: Object.keys(files).length };
};

export const LOC = {
  uisdk: count(
    import.meta.glob<string>("./variant-uisdk/**/*.{ts,tsx,css}", {
      query: "?raw",
      import: "default",
      eager: true,
    }),
  ),
  native: count(
    import.meta.glob<string>("./variant-native/**/*.{ts,tsx,css}", {
      query: "?raw",
      import: "default",
      eager: true,
    }),
  ),
};
