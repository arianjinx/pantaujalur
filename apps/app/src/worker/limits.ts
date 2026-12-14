export const LIMITS = {
  GEO_LIMIT: { namespaceId: "74201", simple: { limit: 20, period: 10 } },
  CITY_LIMIT: { namespaceId: "74202", simple: { limit: 100, period: 10 } },
} as const;

export type LimitName = keyof typeof LIMITS;
