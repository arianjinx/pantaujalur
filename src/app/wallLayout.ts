export type Layout = { cols: number; rows: number };

export const LAYOUTS: { query: string; layout: Layout }[] = [
  { query: "(min-width: 1024px)", layout: { cols: 3, rows: 2 } },
  { query: "(min-width: 640px)", layout: { cols: 2, rows: 2 } },
  { query: "(min-height: 760px)", layout: { cols: 1, rows: 3 } },
  { query: "(min-height: 560px)", layout: { cols: 1, rows: 2 } },
  { query: "all", layout: { cols: 1, rows: 1 } },
];

const FALLBACK_LAYOUT: Layout = { cols: 1, rows: 1 };

export function currentLayoutIndex() {
  return LAYOUTS.findIndex(({ query }) => window.matchMedia(query).matches);
}

export function layoutAt(index: number) {
  return LAYOUTS[index]?.layout ?? FALLBACK_LAYOUT;
}

export function currentPageSize() {
  const { cols, rows } = layoutAt(currentLayoutIndex());
  return cols * rows;
}
