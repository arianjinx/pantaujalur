import { Schema } from "effect";

export const LatLng = Schema.Struct({ lat: Schema.Number, lng: Schema.Number });
export type LatLng = typeof LatLng.Type;

export const Camera = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  streamId: Schema.String,
  address: Schema.String,
  district: Schema.String,
  position: LatLng,
});
export type Camera = typeof Camera.Type;

export const PlaceSource = Schema.Literals(["gps", "search", "map", "gmaps"]);

export const Place = Schema.Struct({
  label: Schema.String,
  position: LatLng,
  source: PlaceSource,
});
export type Place = typeof Place.Type;

export const Route = Schema.Struct({
  path: Schema.Array(LatLng),
  distanceM: Schema.Number,
  durationS: Schema.Number,
});
export type Route = typeof Route.Type;

export const CameraOnRoute = Schema.Struct({
  camera: Camera,
  offsetM: Schema.Number,
  alongM: Schema.Number,
});
export type CameraOnRoute = typeof CameraOnRoute.Type;

export const MALANG_CENTER: LatLng = { lat: -7.9778, lng: 112.6339 };

export function pinLabel({ lat, lng }: LatLng) {
  return `Pin at ${lat.toFixed(5)}, ${lng.toFixed(5)}`;
}
