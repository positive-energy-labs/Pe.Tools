export const docsSources = ["api", "help", "blog", "tbc", "au"] as const;
type DocsSource = (typeof docsSources)[number];

export type DocsHit = {
  source: Exclude<DocsSource, "api">;
  title: string;
  url: string;
  date?: string;
  snippet?: string;
};
