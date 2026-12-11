import { Schema } from "effect";

import { Camera, Place, Route } from "../domain/types";

const Latitude = Schema.FiniteFromString.check(
  Schema.isBetween({ minimum: -90, maximum: 90 }),
);
const Longitude = Schema.FiniteFromString.check(
  Schema.isBetween({ minimum: -180, maximum: 180 }),
);

export const PointQuery = Schema.Struct({ lat: Latitude, lng: Longitude });

export const RouteQuery = Schema.Struct({
  fromLat: Latitude,
  fromLng: Longitude,
  toLat: Latitude,
  toLng: Longitude,
});

export const PlacesQuery = Schema.Struct({
  text: Schema.Trim.check(Schema.isMinLength(2), Schema.isMaxLength(200)),
});

export const MapsLinkQuery = Schema.Struct({
  url: Schema.Trim.check(Schema.isMinLength(8), Schema.isMaxLength(2000)),
});

export const StreamParams = Schema.Struct({ file: Schema.String });
export const FrameParams = Schema.Struct({ streamId: Schema.String });
export const FrameQuery = Schema.Struct({
  fresh: Schema.optional(Schema.String),
});

export const Cameras = Schema.Array(Camera);
export const Places = Schema.Array(Place);
export const PointLabel = Schema.NullOr(Schema.String);
export { Place, Route };

export class Unavailable extends Schema.TaggedError<Unavailable>()(
  "Unavailable",
  { message: Schema.String, timedOut: Schema.optional(Schema.Boolean) },
  { httpApiStatus: 502 },
) {}

export class NoRoute extends Schema.TaggedError<NoRoute>()(
  "NoRoute",
  { message: Schema.String },
  { httpApiStatus: 422 },
) {}

export const API = {
  cameras: "/api/cameras",
  route: "/api/route",
  places: "/api/places",
  pointLabel: "/api/point-label",
  mapsPlace: "/api/maps-place",
  stream: "/api/stream",
  frame: "/api/frame",
} as const;

export function streamUrl(streamId: string) {
  return `${API.stream}/${streamId}.m3u8`;
}

export const SHARED_FRAME_MS = 60_000;
export const HELD_FRAME_MS = 10_000;

export function frameUrl(streamId: string, fresh = false) {
  return `${API.frame}/${streamId}${fresh ? "?fresh=1" : ""}`;
}
