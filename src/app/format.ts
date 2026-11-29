import { Schema } from "effect";

export const BUFFER_OPTIONS_M = [50, 100, 200] as const;
export const BufferM = Schema.Literals(BUFFER_OPTIONS_M);
export type BufferM = typeof BufferM.Type;

export function formatKm(meters: number) {
  return `${(meters / 1000).toFixed(1)} km`;
}

export function kmNumber(meters: number) {
  return (meters / 1000).toFixed(1);
}
